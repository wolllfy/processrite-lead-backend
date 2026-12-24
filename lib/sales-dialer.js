const ZONES=new Set(['America/New_York','America/Chicago','America/Denver','America/Los_Angeles','America/Phoenix','America/Anchorage','Pacific/Honolulu']);
const SOURCES=new Set(['customer_requested_phone_callback','explicit_phone_permission_in_person','explicit_phone_permission_recorded_inbound','explicit_phone_permission_written']);
const OUTCOMES=new Set(['connected','no_answer','busy','wrong_number','requested_followup','permission_withdrawn','not_called']);
const DAY=86400000;
const REVIEW_MS=15*60000;
const fail=(status,message)=>Object.assign(Error(message),{status});
const knownId=v=>typeof v==='string'&&/^[1-9][0-9]{0,17}$/.test(v);
export function phoneKey(value){
 if(typeof value!=='string'||!/^\s*\+?[0-9(). -]{10,24}\s*$/.test(value))return null;
 const digits=value.replace(/\D/g,'').replace(/^1(?=[0-9]{10}$)/,'');
 return /^[2-9][0-9]{2}[2-9][0-9]{6}$/.test(digits)&&!/^\d{3}55501\d{2}$/.test(digits)?digits:null;
}
export function localWindow(timezone,now=new Date()){
 if(!ZONES.has(timezone)||!Number.isFinite(+now))return false;
 const parts=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:timezone,weekday:'short',hour:'2-digit',hourCycle:'h23'}).formatToParts(now).map(p=>[p.type,p.value]));
 return ['Mon','Tue','Wed','Thu','Fri'].includes(parts.weekday)&&Number(parts.hour)>=10&&Number(parts.hour)<17;
}
export function validatePermission(body,now=new Date()){
 if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!['lead_id','timezone','permission_source','permission_at','permission_evidence','dnc_checked','phone_permission_confirmed'].includes(k)))throw fail(400,'Invalid callback details.');
 const {lead_id,timezone,permission_source,permission_at,permission_evidence,dnc_checked,phone_permission_confirmed}=body;
 if(!knownId(lead_id)||!ZONES.has(timezone)||!SOURCES.has(permission_source)||dnc_checked!==true||phone_permission_confirmed!==true)throw fail(400,'Choose an existing lead, confirmed timezone, phone permission, and verified do-not-call check.');
 const timestamp=new Date(permission_at);
 if(typeof permission_at!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(permission_at)||!Number.isFinite(+timestamp)||+timestamp>+now||+now-+timestamp>30*DAY)throw fail(400,'Phone permission must have a verified timestamp within the past 30 days.');
 if(typeof permission_evidence!=='string'||permission_evidence.trim().length<12||permission_evidence.trim().length>500)throw fail(400,'Record the source or reference for the explicit phone permission (12–500 characters).');
 return {lead_id,timezone,permission_source,permission_at:timestamp.toISOString(),permission_evidence:permission_evidence.trim()};
}
export function reviewBlock(row,now=new Date()){
 if(row.archived||phoneKey(row.lead_phone)!==row.phone_key)return 'Lead is archived or its phone has changed.';
 if(row.suppressed||row.sms_opted_out)return 'This number is suppressed; do not call.';
 if(row.status!=='queued')return 'Callback is no longer queued.';
 if(!Number.isFinite(+new Date(row.permission_at))||+new Date(row.permission_at)>+now||+now-+new Date(row.permission_at)>30*DAY)return 'Phone permission has expired.';
 if(!localWindow(row.timezone,now))return 'Outside the allowed weekday 10:00 AM–5:00 PM local calling window.';
 return null;
}
export function validateDisposition(body){
 if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!['outcome','note','manually_called'].includes(k))||!OUTCOMES.has(body.outcome)||typeof body.manually_called!=='boolean'||typeof body.note!=='string'||body.note.trim().length<3||body.note.trim().length>500)throw fail(400,'Choose an outcome and record a brief factual note.');
 if(body.outcome==='not_called'&&body.manually_called)throw fail(400,'Not-called outcomes cannot record a call.');
 if(!['not_called','permission_withdrawn','wrong_number'].includes(body.outcome)&&!body.manually_called)throw fail(400,'This outcome requires confirmation of a manually completed call attempt.');
 return {outcome:body.outcome,note:body.note.trim(),manually_called:body.manually_called};
}
async function transaction(pool,fn){
 const client=await pool.connect();
 try{await client.query('BEGIN');const result=await fn(client);await client.query('COMMIT');return result;}
 catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}
const audit=(db,id,owner,action)=>db.query('INSERT INTO sales_callback_audit(queue_id,actor_id,action) VALUES($1,$2,$3)',[id,owner,action]);
const lock=db=>db.query('SELECT pg_advisory_xact_lock(742619)');
const snapshot=`SELECT q.*,l.name,l.business_name,l.phone lead_phone,l.archived,
 EXISTS(SELECT 1 FROM sales_callback_suppressions s WHERE s.phone_key=q.phone_key) suppressed,
 EXISTS(SELECT 1 FROM processrite_sms_optouts s WHERE s.phone=q.phone_key AND s.opted_out=true) sms_opted_out
 FROM sales_callback_queue q JOIN lead_submissions l ON l.id=q.lead_id`;
function publicRow(row,now=new Date(),owner=null){
 const recentReview=row.status==='reviewed'&&row.reviewed_at&&+now-+new Date(row.reviewed_at)<=REVIEW_MS;
 const validReview=recentReview&&String(row.review_owner)===String(owner)&&!row.archived&&phoneKey(row.lead_phone)===row.phone_key&&!row.suppressed&&!row.sms_opted_out&&localWindow(row.timezone,now)&&+new Date(row.permission_at)<=+now&&+now-+new Date(row.permission_at)<=30*DAY;
 const {lead_phone,phone_key,...safe}=row;
 return {...safe,phone_last_four:phone_key.slice(-4),phone:validReview?'+1'+phone_key:null,review_expires_at:row.reviewed_at?new Date(+new Date(row.reviewed_at)+REVIEW_MS).toISOString():null,block_reason:row.status==='queued'?reviewBlock(row,now):(!validReview&&row.status==='reviewed'?'Review expired or permission, time, lead, or suppression has changed. Do not call.':null)};
}
// Deliberately no voice SDK, token, TwiML, provider, SMS or dial endpoint.
export function mountSalesDialer(app,{pool,env=process.env,limiter=(_req,_res,next)=>next(),now=()=>new Date()}){
 const base='/api/sales-dialer';
 const route=handler=>async(req,res)=>{
  res.set('Cache-Control','no-store');
  if(!req.user)return res.status(401).json({ok:false,message:'Sign in required.'});
  if(req.user.role!=='admin')return res.status(403).json({ok:false,message:'Administrator access required.'});
  if(env.SALES_CALLBACK_REVIEW_ENABLED!=='true')return res.status(503).json({ok:false,message:'Callback review is not enabled.'});
  if(!pool)return res.status(503).json({ok:false,message:'Callback database unavailable.'});
  try{await handler(req,res);}
  catch(error){
   if(error.code==='23505')return res.status(409).json({ok:false,message:'This number or another active review already exists.'});
   if(!error.status)console.error('sales_callback_error',{code:error.code||'UNKNOWN'});
   return res.status(error.status||500).json({ok:false,message:error.status?error.message:'Callback review could not be completed.'});
  }
 };
 app.get(base,limiter,route(async(req,res)=>{
  const result=await pool.query(snapshot+' ORDER BY CASE q.status WHEN \'reviewed\' THEN 0 WHEN \'queued\' THEN 1 ELSE 2 END,q.created_at DESC LIMIT 250');
  return res.json({ok:true,live_call_enabled:false,queue:result.rows.map(r=>publicRow(r,now(),req.user.id))});
 }));
 app.post(base,limiter,route(async(req,res)=>{
  const input=validatePermission(req.body,now());
  const q=await transaction(pool,async db=>{
   await lock(db);
   const lead=(await db.query('SELECT id,phone,archived FROM lead_submissions WHERE id=$1 FOR SHARE',[input.lead_id])).rows[0];
   if(!lead||lead.archived||!phoneKey(lead.phone))throw fail(400,'Choose a current lead with a valid US business callback number.');
   const key=phoneKey(lead.phone);
   if((await db.query('SELECT 1 FROM sales_callback_suppressions WHERE phone_key=$1 UNION ALL SELECT 1 FROM processrite_sms_optouts WHERE phone=$1 AND opted_out=true',[key])).rows.length)throw fail(409,'This number is suppressed.');
   const count=(await db.query("SELECT count(*)::int n FROM sales_callback_queue WHERE phone_key=$1 AND manually_called=true AND closed_at>now()-interval '7 days'",[key])).rows[0].n;
   const recent=(await db.query("SELECT 1 FROM sales_callback_queue WHERE phone_key=$1 AND manually_called=true AND closed_at>now()-interval '24 hours'",[key])).rows.length;
   if(recent||count>=2)throw fail(409,'Respect the 24-hour spacing and two-attempt-per-week limit.');
   const row=(await db.query(`INSERT INTO sales_callback_queue(lead_id,phone_key,timezone,permission_source,permission_at,permission_evidence,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
   [input.lead_id,key,input.timezone,input.permission_source,input.permission_at,input.permission_evidence,req.user.id])).rows[0];
   await audit(db,row.id,req.user.id,'queued');return row.id;
  });
  return res.status(201).json({ok:true,id:String(q)});
 }));
 app.post(base+'/:id/review',limiter,route(async(req,res)=>{
  if(!knownId(req.params.id)||req.body?.dnc_rechecked!==true||req.body?.permission_rechecked!==true||req.body?.holiday_checked!==true)throw fail(400,'Confirm the latest do-not-call, permission, and local holiday check before reviewing.');
  const row=await transaction(pool,async db=>{
   await lock(db);
   const q=(await db.query(snapshot+' WHERE q.id=$1 FOR UPDATE OF q',[req.params.id])).rows[0];
   if(!q)throw fail(404,'Callback not found.');
   const blocked=reviewBlock(q,now());if(blocked)throw fail(409,blocked);
   const active=(await db.query("SELECT 1 FROM sales_callback_queue WHERE status='reviewed'")).rows.length;
   if(active)throw fail(409,'Close the existing review before opening another.');
   const patch=(await db.query("UPDATE sales_callback_queue SET status='reviewed',review_owner=$2,reviewed_at=$3,dnc_verified_at=$3 WHERE id=$1 RETURNING *",[q.id,req.user.id,now()])).rows[0];
   await audit(db,q.id,req.user.id,'reviewed');return {...q,...patch};
  });
  return res.json({ok:true,callback:publicRow(row,now(),req.user.id),live_call_enabled:false});
 }));
 app.post(base+'/:id/disposition',limiter,route(async(req,res)=>{
  if(!knownId(req.params.id))throw fail(400,'Invalid callback.');
  const input=validateDisposition(req.body);
  await transaction(pool,async db=>{
   await lock(db);
   const q=(await db.query(snapshot+' WHERE q.id=$1 FOR UPDATE OF q',[req.params.id])).rows[0];
   if(!q)throw fail(404,'Callback not found.');
   if(q.status==='closed')throw fail(409,'Callback is already closed.');
   if(q.status==='reviewed'&&String(q.review_owner)!==String(req.user.id))throw fail(403,'Only the reviewing administrator can close this callback.');
   if(input.manually_called&&q.status!=='reviewed')throw fail(409,'Review the callback first.');
   await db.query("UPDATE sales_callback_queue SET status='closed',closed_at=$2,outcome=$3,outcome_note=$4,manually_called=$5 WHERE id=$1",[q.id,now(),input.outcome,input.note,input.manually_called]);
   await audit(db,q.id,req.user.id,'closed');
   if(['permission_withdrawn','wrong_number'].includes(input.outcome)){
    await db.query('INSERT INTO sales_callback_suppressions(phone_key,reason,asserted_by) VALUES($1,$2,$3) ON CONFLICT (phone_key) DO NOTHING',[q.phone_key,input.outcome,req.user.id]);
    await audit(db,q.id,req.user.id,'suppressed');
   }
  });
  return res.json({ok:true});
 }));
}
