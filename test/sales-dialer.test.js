import {describe,it,expect,beforeAll,afterAll} from 'vitest';
import fs from 'node:fs';
import express from 'express';
import request from 'supertest';
import {PGlite} from '@electric-sql/pglite';
import {phoneKey,localWindow,validatePermission,reviewBlock,validateDisposition,mountSalesDialer} from '../lib/sales-dialer.js';

const today=new Date('2026-12-22T16:00:00Z');
const details={lead_id:'1',timezone:'America/New_York',permission_source:'customer_requested_phone_callback',permission_at:'2026-12-22T15:30:00Z',permission_evidence:'Customer specifically requested callback, test only.',dnc_checked:true,phone_permission_confirmed:true};
describe('sales callback policy',()=>{
 it('normalizes NANP only and rejects invalid, foreign, extension, known fictional placeholder',()=>{
  expect(phoneKey('+1 (201) 555-0200')).toBe('2015550200');
  for(const phone of ['2015550123','+44 20 1234 5678','2015550200 ext 1','1115550200','1234','+1 201 555 0200x'])expect(phoneKey(phone)).toBeNull();
 });
 it('allows weekday local review times only',()=>{
  expect(localWindow('America/New_York',today)).toBe(true);
  expect(localWindow('America/Los_Angeles',today)).toBe(false);
  expect(localWindow('America/New_York',new Date('2026-12-26T16:00:00Z'))).toBe(false);
  expect(localWindow('not-zone',today)).toBe(false);
 });
 it('requires explicit current phone permission, DNC and known zone',()=>{
  expect(validatePermission(details,today).lead_id).toBe('1');
  for(const patch of [{permission_source:'sms_consent'},{dnc_checked:false},{phone_permission_confirmed:false},{permission_at:'2026-10-01T14:00:00Z'},{permission_at:'2026-12-23T15:30:00Z'},{permission_at:'2026-12-22T15:30'},{timezone:'unknown'},{permission_evidence:'abc'},{phone:'+12125550200'}])expect(()=>validatePermission({...details,...patch},today)).toThrow();
 });
 it('blocks suppressed, changed, archived and expired leads',()=>{
  const row={status:'queued',lead_phone:'2015550200',phone_key:'2015550200',permission_at:details.permission_at,timezone:details.timezone};
  expect(reviewBlock(row,today)).toBeNull();
  for(const patch of [{suppressed:true},{sms_opted_out:true},{archived:true},{lead_phone:'2015550201'},{permission_at:'2026-10-01T14:00:00Z'},{status:'closed'}])expect(reviewBlock({...row,...patch},today)).toBeTruthy();
 });
 it('requires a factual disposition and call attestation',()=>{
  expect(validateDisposition({outcome:'not_called',note:'No call attempted.',manually_called:false}).outcome).toBe('not_called');
  expect(()=>validateDisposition({outcome:'connected',note:'Connected.',manually_called:false})).toThrow();
  expect(()=>validateDisposition({outcome:'not_called',note:'No call.',manually_called:true})).toThrow();
 });
});
describe('sales callback persisted API',()=>{
 let db,pool,app,env,clock;
 beforeAll(async()=>{
  db=new PGlite();await db.waitReady;
  for(const name of ['001_schema.sql','003_user_accounts.sql','006_sales_dialer.sql'])await db.exec(fs.readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
  await db.exec("CREATE TABLE processrite_sms_optouts(phone text PRIMARY KEY,opted_out boolean NOT NULL); INSERT INTO crm_users(username,email,display_name,role,status) VALUES('owner','owner@example.test','Owner','admin','active'),('other','other@example.test','Other','admin','active'),('sales','sales@example.test','Sales','sales','active');");
  await db.exec("INSERT INTO lead_submissions(name,business_name,phone,email,business_type,monthly_processing_volume) VALUES('Fictional','Example','2015550200','a@example.test','Retail','100'),('Same','Example B','+1 (201) 555-0200','b@example.test','Retail','100'),('Another','Example C','2015550201','c@example.test','Retail','100');");
  pool={query:(...x)=>db.query(...x),connect:async()=>({query:(...x)=>db.query(...x),release(){}})};
  clock=today;env={SALES_CALLBACK_REVIEW_ENABLED:'false'};app=express();app.use(express.json());
  app.use((req,_res,next)=>{let role=req.get('x-test-role');if(role)req.user={id:role==='sales'?'3':role==='other'?'2':'1',role:role==='sales'?'sales':'admin'};next();});
  mountSalesDialer(app,{pool,env,now:()=>clock});
 },30000);
 afterAll(async()=>{await db?.close()});
 const path='/api/sales-dialer';
 const req=(method,sub='',role='admin')=>{const r=request(app)[method](path+sub);return role?r.set('x-test-role',role):r;};
 const reviewAttest={dnc_rechecked:true,permission_rechecked:true,holiday_checked:true};
 it('rejects unauthorized, non-admin and disabled feature; real dedup, review, disposition and suppression',async()=>{
  expect((await req('get','','')).status).toBe(401);
  expect((await req('get','','sales')).status).toBe(403);
  expect((await req('get')).status).toBe(503);
  env.SALES_CALLBACK_REVIEW_ENABLED='true';
  const add=await req('post').send(details);expect(add.status).toBe(201);const id=add.body.id;
  expect((await req('post').send({...details,lead_id:'2'})).status).toBe(409);
  let list=await req('get');expect(list.body.live_call_enabled).toBe(false);expect(list.body.queue[0].phone).toBeNull();
  expect((await req('post','/'+id+'/review').send({})).status).toBe(400);
  const approved=await req('post','/'+id+'/review').send(reviewAttest);
  expect(approved.status).toBe(200);expect(approved.body.callback.phone).toBe('+12015550200');
  expect((await req('get','','other')).body.queue[0].phone).toBeNull();
  const second=await req('post').send({...details,lead_id:'3'});expect(second.status).toBe(201);
  expect((await req('post','/'+second.body.id+'/review').send(reviewAttest)).status).toBe(409);
  expect((await req('post','/'+id+'/disposition','other').send({outcome:'not_called',note:'Not called.',manually_called:false})).status).toBe(403);
  clock=new Date(+today+16*60000);expect((await req('get')).body.queue.find(x=>String(x.id)===id).phone).toBeNull();
  expect((await req('post','/'+id+'/disposition').send({outcome:'permission_withdrawn',note:'Customer withdrew permission.',manually_called:false})).status).toBe(200);
  expect((await req('post').send({...details,lead_id:'2'})).status).toBe(409);
  expect((await req('post','/'+id+'/disposition').send({outcome:'not_called',note:'Not called.',manually_called:false})).status).toBe(409);
  expect((await db.query('SELECT action FROM sales_callback_audit WHERE queue_id=$1 ORDER BY id',[id])).rows.map(x=>x.action)).toEqual(['queued','reviewed','closed','suppressed']);
  expect((await req('post','/'+second.body.id+'/disposition').send({outcome:'connected',note:'Connected.',manually_called:true})).status).toBe(409);
  await db.exec("INSERT INTO processrite_sms_optouts(phone,opted_out) VALUES('2015550201',true)");
  expect((await req('post','/'+second.body.id+'/review').send(reviewAttest)).status).toBe(409);
  expect((await req('post','/'+second.body.id+'/disposition').send({outcome:'not_called',note:'Suppressed; no call.',manually_called:false})).status).toBe(200);
  expect((await req('post').send({...details,lead_id:'3'})).status).toBe(409);
  expect((await req('post','/token').send({})).status).toBe(404);
 },30000);
});
