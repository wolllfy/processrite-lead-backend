import express from 'express';
import {z} from 'zod';
export const REFERRAL_STAGES=['new','qualified','proposal','funded','closed','withdrawn'];
const activeStages=['new','qualified','proposal','funded'];
const label=(max)=>z.string().trim().min(1).max(max).refine(s=>!/[\x00-\x1f\x7f]/.test(s));
const inputSchema=z.object({
 business_name:label(120),business_location:label(120),partner_name:label(120),
 channel:z.enum(['phone','email']),contact:label(254),
 share_permission:z.literal(true),channel_permission:z.literal(true),
 permission_source:z.enum(['written','verbal','in_person','other_documented']),
 permission_at:z.string().datetime({offset:true})
}).strict();
const stageSchema=z.object({expected_status:z.enum(REFERRAL_STAGES),status:z.enum(REFERRAL_STAGES),funding_confirmed:z.boolean().optional()}).strict();
function error(status,message){return Object.assign(new Error(message),{status});}
function normalizedName(s){return s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');}
export function normalizeReferralInput(raw,now=new Date()){
 const result=inputSchema.safeParse(raw);
 if(!result.success)throw error(400,'Complete the referral details and both merchant permissions.');
 const input=result.data;
 if(Date.parse(input.permission_at)>now.getTime())throw error(400,'Permission cannot be dated in the future.');
 const business=normalizedName(input.business_name),location=normalizedName(input.business_location);
 if(!business||!location||!normalizedName(input.partner_name))throw error(400,'Enter valid business, location and partner names.');
 let contact;
 if(input.channel==='email'){
  contact=input.contact.toLowerCase();
  if(!z.string().email().safeParse(contact).success)throw error(400,'Enter a valid authorized email address.');
 }else{
  if(!/^[+0-9(). -]+$/.test(input.contact))throw error(400,'Enter a valid US phone number.');
  contact=input.contact.replace(/\D/g,'').replace(/^1(?=\d{10}$)/,'');
  if(!/^[2-9]\d{2}[2-9]\d{6}$/.test(contact))throw error(400,'Enter a valid ten-digit US phone number.');
  contact='+1'+contact;
 }
 return {...input,contact,contact_key:input.channel+':'+contact,business_key:business+'|'+location};
}
export function validateReferralTransition(raw,current){
 const parsed=stageSchema.safeParse(raw);
 if(!parsed.success)throw error(400,'Invalid status change.');
 const {expected_status,status,funding_confirmed}=parsed.data;
 if(expected_status!==current)throw error(409,'The referral changed. Refresh before updating.');
 if(status==='withdrawn'&&current!=='withdrawn')return status;
 if(status==='closed'&&['new','qualified','proposal'].includes(current))return status;
 if(!activeStages.includes(current)||activeStages[activeStages.indexOf(current)+1]!==status)throw error(409,'This stage change is not available.');
 if(status==='funded'&&funding_confirmed!==true)throw error(400,'Confirm documented funding before marking funded.');
 return status;
}
const returnFields='id,business_name,business_location,partner_name,channel,contact,permission_source,permission_at,status,created_at,updated_at,funding_recorded_at,withdrawn_at,created_by';
async function transaction(pool,fn){
 const db=await pool.connect();
 try{await db.query('BEGIN');const value=await fn(db);await db.query('COMMIT');return value;}
 catch(e){await db.query('ROLLBACK').catch(()=>{});throw e;}finally{db.release();}
}
async function requireActiveAdmin(db,actor){
 const result=await db.query("SELECT id FROM crm_users WHERE id=$1 AND role='admin' AND status='active' FOR UPDATE",[actor]);
 if(!result.rows.length)throw error(403,'Administrator access required.');
}
async function appendEvent(db,id,actor,action,from,to){
 await db.query('INSERT INTO sales_referral_events(referral_id,actor_id,action,from_status,to_status) VALUES($1,$2,$3,$4,$5)',[id,actor,action,from,to]);
}
function validatedId(value){if(!/^[1-9]\d{0,17}$/.test(String(value)))throw error(400,'Invalid referral ID.');return String(value);}
export function createSalesReferralRouter({pool,env=process.env,limiter=(_req,_res,next)=>next()}){
 const router=express.Router();
 router.use(limiter,(req,res,next)=>{
  res.set('Cache-Control','no-store');
  if(!req.user)return res.status(401).json({ok:false,message:'Unauthorized.'});
  if(req.user.role!=='admin'||!req.user.id)return res.status(403).json({ok:false,message:'Administrator access required.'});
  if(env.SALES_REFERRALS_ENABLED!=='true')return res.status(404).json({ok:false,message:'Referral desk is not enabled.'});
  if(!pool)return res.status(503).json({ok:false,message:'Referral database is unavailable.'});
  next();
 });
 const route=fn=>async(req,res)=>{try{await fn(req,res);}catch(e){
  if(e.code==='23505')return res.status(409).json({ok:false,message:'A possible duplicate referral exists. Review the current record before creating another.'});
  if(e.code==='42P01')return res.status(503).json({ok:false,message:'Referral migration required.'});
  const status=[400,401,403,404,409,503].includes(e.status)?e.status:500;
  res.status(status).json({ok:false,message:status===500?'Referral request could not be completed.':e.message});
 }};
 router.get('/',route(async(req,res)=>{
  const rawPage=req.query.page??'1';
  if(!/^[1-9]\d{0,4}$/.test(String(rawPage)))throw error(400,'Invalid page.');
  const page=Number(rawPage),limit=50;
  const {rows}=await pool.query('SELECT '+returnFields+' FROM sales_referrals ORDER BY created_at DESC,id DESC LIMIT $1 OFFSET $2',[limit,(page-1)*limit]);
  const counts=(await pool.query('SELECT status,count(*)::int AS count FROM sales_referrals GROUP BY status')).rows;
  const total=counts.reduce((sum,row)=>sum+row.count,0);
  res.json({ok:true,referrals:rows,counts,total,page,page_size:limit});
 }));
 router.post('/',route(async(req,res)=>{
  const data=normalizeReferralInput(req.body);
  const actor=req.user.id;
  const referral=await transaction(pool,async db=>{
   await requireActiveAdmin(db,actor);
   const {rows}=await db.query('INSERT INTO sales_referrals(business_name,business_location,business_key,partner_name,channel,contact,contact_key,share_permission,channel_permission,permission_source,permission_at,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING '+returnFields,
   [data.business_name,data.business_location,data.business_key,data.partner_name,data.channel,data.contact,data.contact_key,data.share_permission,data.channel_permission,data.permission_source,data.permission_at,actor]);
   await appendEvent(db,rows[0].id,actor,'created',null,'new');
   return rows[0];
  });
  res.status(201).json({ok:true,referral});
 }));
 router.patch('/:id/status',route(async(req,res)=>{
  const id=validatedId(req.params.id),actor=req.user.id;
  const referral=await transaction(pool,async db=>{
   await requireActiveAdmin(db,actor);
   const {rows}=await db.query('SELECT id,status FROM sales_referrals WHERE id=$1 FOR UPDATE',[id]);
   if(!rows.length)throw error(404,'Referral not found.');
   const current=rows[0].status,status=validateReferralTransition(req.body,current);
   const result=await db.query("UPDATE sales_referrals SET status=$1,updated_at=now(),funding_recorded_at=CASE WHEN $1='funded' THEN now() ELSE funding_recorded_at END,withdrawn_at=CASE WHEN $1='withdrawn' THEN now() ELSE withdrawn_at END WHERE id=$2 RETURNING "+returnFields,[status,id]);
   await appendEvent(db,id,actor,status==='withdrawn'?'permission_withdrawn':'status_changed',current,status);
   return result.rows[0];
  });
  res.json({ok:true,referral});
 }));
 router.get('/:id/events',route(async(req,res)=>{
  const id=validatedId(req.params.id);
  const {rows}=await pool.query('SELECT e.id,e.action,e.from_status,e.to_status,e.created_at,u.display_name AS actor FROM sales_referral_events e JOIN crm_users u ON u.id=e.actor_id WHERE e.referral_id=$1 ORDER BY e.id DESC LIMIT 100',[id]);
  res.json({ok:true,events:rows});
 }));
 return router;
}
export function mountSalesReferrals(app,options){app.use('/api/sales/referrals',createSalesReferralRouter(options));}

