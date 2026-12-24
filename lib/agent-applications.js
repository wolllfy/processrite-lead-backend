import {z} from 'zod';
import rateLimit from 'express-rate-limit';
import {transaction} from './accounts.js';
export const consentVersion='recruiting-interest-v1';
export const gateKeys=['interview','processor_eligibility','classification_terms','training','access_review'];
export const agentIntakeSchema=z.object({
 name:z.string().trim().min(2).max(120),
 email:z.string().trim().email().max(160).transform(x=>x.toLowerCase()),
 territory:z.string().trim().min(2).max(120),
 availability:z.enum(['5 hours/week','10 hours/week','15–20 hours/week','Full-time interest']),
 experience:z.enum(['New to merchant services','Retail / restaurant sales','Payment processing / POS','Other B2B sales']),
 interest:z.enum(['Field sales & merchant acquisition','Inside sales & warm callbacks','Account relationships']),
 recruiting_consent:z.literal(true), no_offer_ack:z.literal(true), consent_version:z.literal(consentVersion),
 website:z.string().max(250).optional().default('')
}).strict();
const reviewSchema=z.object({
 status:z.enum(['pending','reviewing','ready_for_onboarding','declined','withdrawn']),
 gates:z.object({interview:z.boolean(),processor_eligibility:z.boolean(),classification_terms:z.boolean(),training:z.boolean(),access_review:z.boolean()}).strict()
}).strict();
const enabled=env=>env.AGENT_APPLICATIONS_ENABLED==='true';
const okResponse={ok:true,message:'Thank you. If your submission is eligible for review, the team may contact you about recruiting.'};
const sendError=(res,status,message)=>res.status(status).json({ok:false,message});
const asyncRoute=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
const admin=(req,res,next)=>req.user?.role==='admin'?next():sendError(res,403,'Administrator access required.');
export function mountPublicAgentApplications(app,{pool,env,limiter=rateLimit({windowMs:60*60*1000,limit:5,standardHeaders:true,legacyHeaders:false})}){
 app.get('/api/agent-applications/status',(_req,res)=>res.set('Cache-Control','no-store').json({ok:true,enabled:enabled(env),consent_version:consentVersion}));
 app.post('/api/agent-applications',limiter,asyncRoute(async(req,res)=>{
  if(!enabled(env)||!pool) return sendError(res,503,'Applications are not open at this time.');
  if(!req.is('application/json'))return sendError(res,415,'Use JSON.');
  const value=agentIntakeSchema.safeParse(req.body);if(!value.success)return sendError(res,400,'Enter valid application information and confirm both acknowledgments.');
  const {name,email,territory,availability,experience,interest,website}=value.data;
  if(website)return res.status(202).json(okResponse);
  await pool.query(`WITH entry AS (INSERT INTO sales_agent_applications(name,email,territory,availability,experience,interest,consent_version) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(email) DO NOTHING RETURNING id) INSERT INTO sales_agent_application_events(application_id,action) SELECT id,'received' FROM entry`,[name,email,territory,availability,experience,interest,consentVersion]);
  return res.set('Cache-Control','no-store').status(202).json(okResponse);
 }));
}
export function mountAgentAdministration(app,{pool,env,limiter=(_req,_res,next)=>next()}){
 app.get('/api/admin/agent-applications',limiter,admin,asyncRoute(async(_req,res)=>{
  if(!enabled(env)||!pool)return sendError(res,503,'Agent applications are not enabled.');
  const {rows}=await pool.query('SELECT id,name,email,territory,availability,experience,interest,consent_version,consent_at,status,gates,reviewed_by,created_at,updated_at FROM sales_agent_applications ORDER BY created_at DESC,id DESC LIMIT 200');
  res.set('Cache-Control','no-store').json({ok:true,applications:rows});
 }));
 app.patch('/api/admin/agent-applications/:id',limiter,admin,asyncRoute(async(req,res)=>{
  if(!enabled(env)||!pool)return sendError(res,503,'Agent applications are not enabled.');
  if(!/^\d{1,18}$/.test(req.params.id))return sendError(res,400,'Invalid application.');
  const value=reviewSchema.safeParse(req.body);if(!value.success)return sendError(res,400,'Invalid review.');
  const {status,gates}=value.data;
  if(status==='ready_for_onboarding'&&!gateKeys.every(k=>gates[k]))return sendError(res,409,'Every approval gate is required.');
  const result=await transaction(pool,async db=>{
   const actor=(await db.query("SELECT id FROM crm_users WHERE id=$1 AND role='admin' AND status='active' FOR UPDATE",[req.user.id])).rows[0];if(!actor)return {status:403};
   const current=(await db.query('SELECT status FROM sales_agent_applications WHERE id=$1 FOR UPDATE',[req.params.id])).rows[0];if(!current)return {status:404};
   if(['declined','withdrawn'].includes(current.status))return {status:409};
   const saved=(await db.query('UPDATE sales_agent_applications SET status=$1,gates=$2::jsonb,reviewed_by=$3,updated_at=now() WHERE id=$4 RETURNING id,status,gates,updated_at',[status,JSON.stringify(gates),req.user.id,req.params.id])).rows[0];
   await db.query('INSERT INTO sales_agent_application_events(application_id,actor_id,action) VALUES($1,$2,$3)',[req.params.id,req.user.id,'review_'+status]);return {status:200,saved};
  });
  if(result.status!==200)return sendError(res,result.status,'Application cannot be changed.');
  res.json({ok:true,application:result.saved});
 }));
}
