import {beforeAll,afterAll,expect,it} from 'vitest';
import {PGlite} from '@electric-sql/pglite';
import fs from 'node:fs';
import express from 'express';
import request from 'supertest';
import {createSalesReferralRouter,normalizeReferralInput,validateReferralTransition} from '../lib/sales-referrals.js';
let db,app,off;
const now=new Date('2026-12-24T18:00:00Z');
const sample={business_name:'Example Shop',business_location:'Sample City, NJ',partner_name:'Example Accounting',channel:'phone',contact:'2025550106',share_permission:true,channel_permission:true,permission_source:'written',permission_at:'2026-12-20T18:00:00Z'};
function appWith(pool,enabled){
 const app=express();app.use(express.json());app.use((req,_res,next)=>{if(req.get('x-test-role'))req.user={id:1,role:req.get('x-test-role')};next()});app.use('/referrals',createSalesReferralRouter({pool,env:enabled?{SALES_REFERRALS_ENABLED:'true'}:{}}));return app;
}
beforeAll(async()=>{db=new PGlite();await db.waitReady;await db.exec(fs.readFileSync(new URL('../migrations/003_user_accounts.sql',import.meta.url),'utf8'));const migration=fs.readFileSync(new URL('../migrations/005_sales_referrals.sql',import.meta.url),'utf8');await db.exec(migration);await db.exec(migration);await db.query("INSERT INTO crm_users(username,email,display_name,role,status) VALUES('example','example@example.test','Example Owner','admin','active')");const pool={query:(...args)=>db.query(...args),connect:async()=>({query:(...args)=>db.query(...args),release(){}})};app=appWith(pool,true);off=appWith(pool,false);},30000);
afterAll(async()=>db?.close());
it('normalizes contacts and rejects future dates, missing permissions, arbitrary fields',()=>{
 expect(normalizeReferralInput(sample,now).contact).toBe('+12025550106');
 expect(()=>normalizeReferralInput({...sample,permission_at:'2027-01-01T00:00:00Z'},now)).toThrow(/future/);
 expect(()=>normalizeReferralInput({...sample,channel_permission:false},now)).toThrow(/permissions/);
 expect(()=>normalizeReferralInput({...sample,card_number:'invalid'},now)).toThrow(/permissions/);
 expect(()=>normalizeReferralInput({...sample,contact:'123'},now)).toThrow(/phone/);
 expect(normalizeReferralInput({...sample,channel:'email',contact:'ABC@example.test'},now).contact).toBe('abc@example.test');
});
it('rejects skips, stale changes, funding without evidence and withdrawal reversal',()=>{
 expect(()=>validateReferralTransition({expected_status:'new',status:'funded',funding_confirmed:true},'new')).toThrow(/not available/);
 expect(()=>validateReferralTransition({expected_status:'new',status:'qualified'},'proposal')).toThrow(/changed/);
 expect(()=>validateReferralTransition({expected_status:'proposal',status:'funded'},'proposal')).toThrow(/documented funding/);
 expect(()=>validateReferralTransition({expected_status:'withdrawn',status:'qualified'},'withdrawn')).toThrow(/not available/);
 expect(validateReferralTransition({expected_status:'funded',status:'withdrawn'},'funded')).toBe('withdrawn');
});
it('blocks anonymous, non-admin and disabled flag before database mutations',async()=>{
 expect((await request(app).post('/referrals').send(sample)).status).toBe(401);
 expect((await request(app).post('/referrals').set('x-test-role','sales').send(sample)).status).toBe(403);
 expect((await request(off).post('/referrals').set('x-test-role','admin').send(sample)).status).toBe(404);
 expect((await db.query('SELECT count(*)::int n FROM sales_referrals')).rows[0].n).toBe(0);
});
it('persists a permissioned referral, deduplicates normalized contact and business and records status events',async()=>{
 const create=await request(app).post('/referrals').set('x-test-role','admin').send(sample);
 expect(create.status).toBe(201);
 const id=create.body.referral.id;
 const duplicate=await request(app).post('/referrals').set('x-test-role','admin').send({...sample,business_name:'Another Shop',contact:'+1 (202) 555-0106'});
 expect(duplicate.status).toBe(409);
 const duplicateBusiness=await request(app).post('/referrals').set('x-test-role','admin').send({...sample,business_name:'example-shop',contact:'2025550107'});
 expect(duplicateBusiness.status).toBe(409);
 const list=await request(app).get('/referrals').set('x-test-role','admin');expect(list.body.total).toBe(1);
 const change=(from,to,confirmed)=>request(app).patch('/referrals/'+id+'/status').set('x-test-role','admin').send({expected_status:from,status:to,...(confirmed?{funding_confirmed:true}:{})});
 expect((await change('new','funded',true)).status).toBe(409);
 expect((await change('new','qualified')).status).toBe(200);
 expect((await change('new','qualified')).status).toBe(409);
 expect((await change('qualified','proposal')).status).toBe(200);
 expect((await change('proposal','funded')).status).toBe(400);
 const funded=await change('proposal','funded',true);expect(funded.status).toBe(200);expect(funded.body.referral.funding_recorded_at).toBeTruthy();
 const withdrawn=await change('funded','withdrawn');expect(withdrawn.status).toBe(200);expect(withdrawn.body.referral.withdrawn_at).toBeTruthy();
 expect((await change('withdrawn','qualified')).status).toBe(409);
 const history=await request(app).get('/referrals/'+id+'/events').set('x-test-role','admin');expect(history.body.events).toHaveLength(5);expect(history.body.events[0].action).toBe('permission_withdrawn');expect(history.body.events[0].actor).toBe('Example Owner');
 expect((await request(app).get('/referrals').set('x-test-role','viewer')).status).toBe(403);
 expect((await request(app).post('/referrals').set('x-test-role','admin').send({...sample,contact:'2025550109',share_permission:false})).status).toBe(400);
 expect((await db.query('SELECT count(*)::int n FROM sales_referrals')).rows[0].n).toBe(1);
});

