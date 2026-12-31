import assert from "node:assert/strict";
import fs from "node:fs";
import {convertNote} from "../src/sandbox/windows/note.ts";
import {noteCommand,voiceStatus} from "../src/phone_voice.ts";
import { DatabaseSync } from "node:sqlite";
import {migrateMissions,MissionStore} from "../src/missions.ts";
import {OwnerDesk} from "../src/owner_desk.ts";
import {CredentialStore,redactPayloadForRouter} from "../src/security/credentials.ts";
import {validateText} from "../src/sandbox/scope.ts";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
const wav=fs.readFileSync(new URL("../docs/phase8/bm_lewis-1.0.wav",import.meta.url));
const db=new DatabaseSync(":memory:");
const token="000000:"+ "synthetic".repeat(4);
const now=Date.now,original=globalThis.fetch;
const dir=mkdtempSync(join(tmpdir(),"desk-notes-"));
const signal=new AbortController().signal;
try{
 const creds=new CredentialStore(dir);
 creds.set("TELEGRAM_BOT_TOKEN",token,false);
 assert(!creds.get("TELEGRAM_BOT_TOKEN"));
 assert(creds.telegramToken()===token);
 assert(!redactPayloadForRouter("bot"+token).includes(token));
 assert.throws(()=>validateText(token));
 const blob=await voiceStatus("synthetic",42,async()=>wav,signal);
 const note=Buffer.from(await (blob.get("voice") as Blob).arrayBuffer());
 assert.equal(note.subarray(0,4).toString(),"OggS");
 assert.equal(blob.get("chat_id"),"42");
 await assert.rejects(convertNote(Buffer.alloc(100),false,signal));
 const abort=new AbortController();abort.abort();await assert.rejects(convertNote(note,false,abort.signal));
 let calls=0;
 globalThis.fetch=async(url,options)=>{
   assert(String(url).startsWith("https://api.telegram.org/file/"));
   assert.equal(options?.redirect,"error");
   calls++;
   return new Response(new Uint8Array(note));
 };
 await assert.rejects(noteCommand(token,"../other",signal));
 assert.equal(calls,0);
 const text=await noteCommand(token,"voice/file_2.oga",signal);
 assert.match(text,/tests? passed/i);
 assert.equal(calls,1);
 console.log("PASS signed-in sender fixture, isolated Opus round trip, local speech, cancellation and scoped fetch");
 db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT,applied_at INTEGER)");
 migrateMissions(db);
 const desk=new OwnerDesk(db,new MissionStore(db));
 let clock=new Date(2026,10,8,22,45).getTime();
 Date.now=()=>clock;
 const update=(id:number,text:string)=>({update_id:id,message:{date:Math.floor(clock/1000),from:{id:42,is_bot:false},chat:{id:42,type:"private"},text}});
 const code=desk.begin(token);
 clock+=121000;
 desk.receive(update(1,"/pair "+code),token);assert(!desk.status(token).paired);
 desk.receive(update(2,"/pair "+desk.begin(token)),token);
 assert.equal(desk.status(token).queued,1);
 clock+=4*3600000;desk.scan();assert.equal(desk.status(token).queued,1);
 clock+=6*3600000;desk.scan();desk.scan();assert.equal(desk.status(token).queued,2);
 desk.action("enable_voice",token);
 desk.setSpeaker(async()=>wav);
 desk.receive(update(3,"/brief"),token);
 const methods:string[]=[];
 for(let i=0;i<3;i++){
  await desk.pump(token,async(method,body:any)=>{
   if(method==="getUpdates"){assert.equal(body.offset,4);return []}
   methods.push(method);
   if(method==="sendVoice")assert(body instanceof FormData);
   return {message_id:methods.length}
  })
 }
 assert.deepEqual(methods,["sendMessage","sendMessage","sendVoice"]);
 assert.equal(desk.status(token).queued,0);
 console.log("PASS expired pairing, overnight quiet period, one morning digest, spoken status and no live transport");
 desk.unlink();desk.close();
}finally{Date.now=now;globalThis.fetch=original;db.close();rmSync(dir,{recursive:true,force:true})}
