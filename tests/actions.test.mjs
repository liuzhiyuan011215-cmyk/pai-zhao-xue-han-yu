// Run with Node 24+ and the project's drizzle-orm + zod. No Muse services or user data.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {stripTypeScriptTypes} from 'node:module';
import {drizzle} from 'drizzle-orm/sqlite-proxy';
import * as orm from 'drizzle-orm';
import * as sqlite from 'drizzle-orm/sqlite-core';
import {z} from 'zod';
import * as fsrs from '../server/src/fsrs.ts';

const read = file => readFileSync(new URL('../' + file,import.meta.url), 'utf8');
// Substitute the host-only imports while retaining the action contracts and queries.
function load(file, env, result) {
  const src = read('server/src/' + file + '.ts').replace(/^import .*$/gm, '').replace(/^export /gm, '');
  return Function(...Object.keys(env), stripTypeScriptTypes(src) + '\nreturn ' + result)(...Object.values(env));
}
const schema = load('schema', sqlite, '{words,photos,wordAnchors,blobCleanup}');
const actions = load('actions', {...orm,...fsrs,z,schema,defineAction:x=>x,privilegedContracts:{synthesizeKoreanSpeech:'ko',synthesizeEnglishSpeech:'en'}}, 'Actions');
const item = {korean:'컵',chinese:'杯子',romanization:'keop',pronunciation:'',etymology:'',collocations:[],example_ko:'컵을 주세요.',example_zh:'请给我杯子',x:35,y:20};
const photo = {uploadId:'A',mimeType:'image/jpeg',dataBase64:'eA=='.padStart(100,'A'),width:100,height:100};
const anchor = {wordId:1,photoId:1};
const grade = {wordId:1,grade:'known',expectedReviewCount:0};

function setup(t) {
  const mem = new DatabaseSync(':memory:');
  t.after(()=>mem.close());
  for(const {tag} of JSON.parse(read('drizzle/meta/_journal.json')).entries)
    for (const sql of read('drizzle/' + tag + '.sql').split('--> statement-breakpoint')) mem.exec(sql);
  const db = drizzle(async (sql,params,method)=>{
    await ctx.beforeSQL?.(sql);
    const st=mem.prepare(sql);
    st.setReturnArrays(true);
    if(method==='run'){st.run(...params);return {rows:[]}}
    return {rows:method==='get'?st.get(...params):st.all(...params)};
  });
  const files=new Set();
  const ctx={
    db:()=>db,invalidateQueries(){},
    blobs:{head:async k=>files.has(k)?{}:null,put:async k=>files.add(k),
      getUrl:async k=>'https://test.invalid/'+k,delete:async k=>files.delete(k)},
    inference:{complete:async()=>({items:[item],...item})},
    executePrivileged:async()=>({dataBase64:'YQ=='})
  };
  const call=async(name,args={})=>{
    const a=actions[name];
    return a.response.parse(await a.handler(ctx,a.request.parse(args)));
  };
  return {call,mem,ctx,files};
}

test('retrying a completed capture reuses the photo and its single anchor',async t=>{
  const {call,files}=setup(t);
  const first=await call('analyzePhoto',photo);
  assert(first.ok);
  assert.deepEqual(await call('analyzePhoto',photo),first);
  assert.equal((await call('getHome')).photos.length,1);
  assert.equal(files.size,1);
});

test('failed label batch keeps manual words and rolls back only new data',async t=>{
  const {call,mem,files,ctx}=setup(t);
  await call('addWord',{korean:'컵'});
  ctx.inference.complete=async()=>({items:[item,{...item,korean:'접시'}]});
  mem.exec("CREATE TRIGGER abort_test BEFORE INSERT ON word_anchors BEGIN SELECT RAISE(ABORT,'test'); END");
  const result=await call('analyzePhoto',photo).catch(()=>({ok:false}));
  assert(!result.ok);
  assert.equal((await call('getHome')).photos.length,0);
  assert.deepEqual((await call('listWords')).words.map(w=>w.korean),['컵']);
  assert.equal(files.size,0);
});

for (const mode of ['grade', 'shared', 'deletePhoto']) {
  test('a late '+mode+' update cannot be erased by a stale deletion',async t=>{
    const {call,ctx}=setup(t);
    await call('analyzePhoto',photo);
    let ran=false;
    ctx.beforeSQL=async sql=>{
      if(ran||!sql.startsWith('delete from "words"'))return;
      ran=true;
      if(mode==='grade')assert((await call('gradeWord',grade)).ok);
      else assert((await call('analyzePhoto',{...photo,uploadId:'B'})).ok);
    };
    if(mode==='deletePhoto')await call('deletePhoto',{photoId:1});
    else await call('removeAnchor',{...anchor,discardIfNew:true});
    assert(ran);
    const {words}=await call('listWords');
    assert.equal(words.length,1);
    if(mode==='grade')assert.equal(words[0].reviewCount,1);
    else assert.equal((await call('getPhoto',{photoId:2})).words.length,1);
  });
}
test('deletion during inference never leaves a dangling label',async t=>{
  const {ctx,call}=setup(t);
  await call('addWord',{korean:item.korean});
  ctx.inference.complete=async()=>{await call('deleteWord',{wordId:1});return {items:[item]}};
  const result=await call('analyzePhoto',photo);
  assert.equal((await call('getPhoto',{photoId:result.photoId})).words.length,1);
  ctx.inference.complete=async()=>{await call('deletePhoto',{photoId:1});return item};
  assert.equal((await call('pinWordAtPoint',{...photo,photoId:1,x:15,y:25})).ok,false);
  assert.equal((await call('getHome')).totalWords,0);
});

test('discard removes a new label once and preserves manually entered words',async t=>{
  const {call}=setup(t);
  await call('analyzePhoto',photo);
  assert.equal((await call('removeAnchor',{...anchor,discardIfNew:true})).wordDeleted,true);
  await call('addWord',{korean:item.korean});
  await call('analyzePhoto',{...photo,uploadId:'B'});
  await call('deletePhoto',{photoId:2});
  assert.equal((await call('getHome')).totalWords,1);
});

for (const mode of ['discard','rename','getUrl','move']) {
  test('stale or inaccessible sticker is never published: '+mode,async t=>{
    const {call,ctx,files}=setup(t);
    await call('analyzePhoto',photo);
    ctx.executePrivileged=async()=>{
      if(mode==='discard') await call('removeAnchor',{...anchor,discardIfNew:true});
      if(mode==='rename') await call('updateWord',{wordId:1,korean:'접시',chinese:'盘子',romanization:'',exampleKo:'',exampleZh:''});
      if(mode==='move') await call('pinWordAtPoint',{...photo,photoId:1,x:60,y:33});
      if(mode==='getUrl') ctx.blobs.getUrl=async()=>{throw Error('unavailable')};
      return {dataBase64:'YQ=='};
    };
    assert.equal((await call('ensureSticker',{...photo,...anchor})).ok,false);
    assert.equal([...files].filter(k=>k.endsWith('.png')).length,0);
  });
}
test('sticker work is shared and transient cleanup failures retry',async t=>{
  const {call,ctx,files}=setup(t);
  await call('analyzePhoto',photo);
  let calls=0;
  ctx.executePrivileged=async()=>{calls++;await new Promise(r=>setTimeout(r,10));return {dataBase64:'YQ=='}};
  const jobs=await Promise.all([1,2].map(()=>call('ensureSticker',{...photo,...anchor})));
  assert(jobs.every(r=>r.ok));
  assert.equal(calls,1);
  const original=ctx.blobs.delete;
  ctx.blobs.delete=async()=>{throw Error('retry')};
  await call('deleteWord',anchor);
  ctx.blobs.delete=original;
  await call('deletePhoto',anchor);
  assert.equal(files.size,0);
});
test('overlapping bulk and tap speech requests share synthesis with separate sentence audio',async t=>{
  const {call,ctx}=setup(t);
  await call('analyzePhoto',photo);
  const calls=[];
  ctx.executePrivileged=async(_,a)=>{calls.push(a);await new Promise(r=>setTimeout(r,10));return {dataBase64:'YQ=='}};
  const word={kind:'word',text:item.korean};
  const [warm,clip]=await Promise.all([call('warmSpeechCache'),call('getSpeech',word)]);
  assert(warm.ok && clip.ok);
  assert.match(clip.url,/muse-ko-v2/);
  assert.equal((await call('warmSpeechCache')).skipped,1);
  assert.match((await call('getSpeech',{...word,kind:'sentence'})).url,/muse-ko-v1/);
  assert.deepEqual(calls,[word,{...word,kind:'sentence'}]);
});
test('one grade wins, home and review queue agree on the ten-minute relearn time',async t=>{
  const {call}=setup(t);
  await call('analyzePhoto',photo);
  const before=Date.now();
  const results=await Promise.all([1,2].map(()=>call('gradeWord',{...grade,grade:'forgot'})));
  assert.equal(results.filter(r=>r.ok).length,1);
  const home=await call('getHome');
  assert.equal(home.dueCount,0);
  assert.equal(home.nextDueAt,(await call('reviewQueue')).nextDueAt);
  assert(Date.parse(home.nextDueAt)>=before+600000);
  await call('deletePhoto',anchor);
  assert.equal((await call('listWords')).words[0].reviewCount,1);
});

test('concurrent replay creates one photo, pin updates its anchor without duplicating it',async t=>{
  const {call,files}=setup(t);
  const responses=await Promise.all([call('analyzePhoto',photo),call('analyzePhoto',photo)]);
  assert(responses.some(r=>r.ok));
  assert.equal(files.size,1);
  const result=await call('pinWordAtPoint',{...photo,photoId:1,x:30,y:20});
  assert(result.ok && !result.isNew);
  assert.equal(result.word.x,30);
  assert.equal((await call('getPhoto',anchor)).words.length,1);
  assert.equal((await call('getHome')).photos.length,1);
});

test('a real retake has its own ID and retains the shared word until its last photo is removed',async t=>{
  const {call,files}=setup(t);
  await call('analyzePhoto',photo);
  await call('ensureSticker',{...photo,...anchor});
  const other=await call('analyzePhoto',{...photo,uploadId:'B'});
  assert.equal(other.knownWordCount,1);
  await call('deletePhoto',anchor);
  assert.equal((await call('getPhoto',{photoId:2})).words.length,1);
  assert.equal(files.size,2);
  await call('deletePhoto',{photoId:2});
  assert.equal(files.size,0);
  assert.equal((await call('getHome')).totalWords,0);
});

test('read-only speech falls back to inline MP3 and warming never claims a broken URL',async t=>{
  const {call,ctx}=setup(t);
  await call('analyzePhoto',photo);
  assert.equal((await call('warmSpeechCache')).warmed,1);
  ctx.blobs.getUrl=async()=>{throw Error('not available')};
  ctx.blobs.put=async()=>{throw Error('read only')};
  assert.equal((await call('warmSpeechCache')).failed,1);
  const result=await call('getSpeech',{kind:'word',text:item.korean});
  assert(result.ok && result.dataBase64 && !result.url);
});

test('a pin racing deletion cannot commit an anchor for a missing photo',async t=>{
  const {ctx,call,mem}=setup(t);
  await call('analyzePhoto',photo);
  ctx.inference.complete=async()=>({...item,korean:'접시'});
  let racing=true;
  ctx.beforeSQL=async sql=>{
    if(!racing||!sql.startsWith('insert into "word_anchors"'))return;
    racing=false;
    await call('deletePhoto',anchor);
  };
  const r=await call('pinWordAtPoint',{...photo,photoId:1,x:30,y:20}).catch(()=>({ok:false}));
  assert.equal(r.ok,false);
  assert.equal((await call('getHome')).totalWords,0);
  assert.equal(mem.prepare('select count(*) n from word_anchors').get().n,0);
});

test('discarding a stale already-unpinned card never deletes the saved word',async t=>{
  const {call}=setup(t);
  await call('analyzePhoto',photo);
  await call('removeAnchor',anchor);
  assert.equal((await call('removeAnchor',{...anchor,discardIfNew:true})).wordDeleted,false);
  assert.equal((await call('getHome')).totalWords,1);
});

const en = {language:'en'};
const englishItem = {english:'shopping bag',chinese:'购物袋',pronunciation:'ʃɑpɪŋ bæɡ',etymology:'shopping + bag',
  collocations:[{en:'carry a shopping bag',zh:'提购物袋'}], example_en:'I need a shopping bag.',example_zh:'我需要一个购物袋。',x:35,y:20};

test('capture, pin and review use the chosen language while old clients stay Korean',async t=>{
  const {call,ctx}=setup(t);
  const koPhoto=await call('analyzePhoto',photo);
  assert.equal((await call('getHome',en)).totalWords,0);
  const prompts=[];
  ctx.inference.complete=async(prompt,{schema})=>{
    prompts.push(prompt);
    return schema.parse({items:[englishItem,{...englishItem,english:'Shopping  Bag'}],...englishItem});
  };
  const upload={...photo,...en,uploadId:'B'};
  const saved=await call('analyzePhoto',upload);
  assert.equal(saved.newWordCount,1);
  assert.equal(saved.wordCount,1);
  assert.deepEqual(await call('analyzePhoto',upload),saved);
  assert.equal((await call('analyzePhoto',{...photo,...en})).ok,false);
  const pin=await call('pinWordAtPoint',{...photo,photoId:saved.photoId,x:60,y:20});
  assert(pin.ok && !pin.isNew);
  assert.equal(pin.word.language,'en');
  assert.equal(pin.word.exampleKo,englishItem.example_en);
  assert.equal(pin.word.collocations,'carry a shopping bag|提购物袋');
  assert.equal(pin.word.romanization,'');
  assert.equal(prompts.length,2);
  for(const prompt of prompts) {
    assert.match(prompt,/英语/);
    assert.doesNotMatch(prompt,/韩语|TOPIK|컵/);
  }
  const home=await call('getHome',en);
  assert.deepEqual(home.photos.map(p=>p.id),[saved.photoId]);
  assert.equal(home.totalWords,1);
  assert.deepEqual(home.duePreview.map(w=>w.korean),['shopping bag']);
  assert.deepEqual((await call('getHome')).photos.map(p=>p.id),[koPhoto.photoId]);
  assert.deepEqual((await call('getReviewStats',en)).dueWords,['shopping bag']);
  assert.deepEqual((await call('getReviewStats')).dueWords,['컵']);
  assert.deepEqual((await call('listWords',{...en,query:'BAG'})).words.map(w=>w.id),[pin.word.id]);
  assert((await call('gradeWord',{...grade,wordId:pin.word.id})).ok);
  assert.equal((await call('reviewQueue',en)).words.length,0);
  assert.equal((await call('reviewQueue')).words[0].language,'ko');
  assert.equal((await call('getHome')).nextDueAt,null);
  assert.equal((await call('getHome',en)).nextDueAt,(await call('reviewQueue',en)).nextDueAt);
  await call('deletePhoto',{photoId:saved.photoId});
  assert.equal((await call('listWords',en)).words[0].reviewCount,1);
  assert.equal((await call('getHome')).photos.length,1);
});

test('manual entry and edits deduplicate within a language, preserving English word boundaries',async t=>{
  const {call,ctx}=setup(t);
  assert((await call('addWord',{korean:'USB'})).ok);
  ctx.inference.complete=async(prompt,{schema})=>{
    assert.match(prompt,/英语/);
    return schema.parse({items:[englishItem],...englishItem});
  };
  const usb=await call('addWord',{...en,korean:'USB'});
  assert(usb.ok);
  assert(!(await call('addWord',{...en,korean:'usb'})).ok);
  const capture=await call('analyzePhoto',{...photo,...en});
  assert(capture.ok);
  const newWord=await call('addWord',{...en,korean:'ice cream'});
  assert(newWord.ok);
  assert((await call('addWord',{...en,korean:'icecream'})).ok);
  const [word]=(await call('listWords',{...en,query:'usb'})).words;
  assert.equal(word.pronunciation,englishItem.pronunciation);
  assert.equal(word.romanization,'');
  assert(!(await call('updateWord',{...word,wordId:usb.wordId,korean:'Ice  Cream'})).ok);
  assert((await call('updateWord',{...word,wordId:usb.wordId,korean:'USB drive'})).ok);
  assert(!(await call('addWord',{...en,korean:'USB DRIVE'})).ok);
  assert.deepEqual((await call('listWords')).words.map(w=>w.korean),['USB']);
  await assert.rejects(call('getHome',{language:'fr'}));
});

test('English and Korean never share MP3s, even for the same spelling',async t=>{
  const {call,ctx}=setup(t);
  await call('addWord',{korean:'USB'});
  ctx.inference.complete=async()=>englishItem;
  await call('addWord',{...en,korean:'USB',chinese:'接口'});
  const calls=[];
  ctx.executePrivileged=async(contract,args)=>{calls.push([contract,args.text]);return {dataBase64:'YQ=='}};
  const word={kind:'word',text:'USB'};
  const [koClip,enClip]=await Promise.all([call('getSpeech',word),call('getSpeech',{...word,...en})]);
  assert.match(koClip.url,/muse-ko-v2/);
  assert.match(enClip.url,/muse-en-v1/);
  assert.equal((await call('warmSpeechCache',en)).skipped,1);
  assert.equal((await call('warmSpeechCache')).skipped,1);
  const sentence=await call('getSpeech',{...en,text:'Try this cable.'});
  assert.match(sentence.url,/muse-en-v1/);
  assert.deepEqual(calls.sort(),[['en','Try this cable.'],['en','USB'],['ko','USB']]);
});

test('the Muse CLI receives English verbatim and Korean noun endings only in Korean word mode',async()=>{
  const commands=[];
  const handlers=load('privileged',{z,definePrivilegedContracts:x=>x,definePrivilegedHandlers:(_,h)=>h,
    join:()=>'/mock.mp3',tmpdir:()=>'',randomUUID:()=>'',readFile:async()=>Buffer.from('audio'),unlink:async()=>{},
    spawn:(cmd,args)=>{
      const child={stdout:{on(){}},stderr:{on(){}},stdin:{on(){},end(text){commands.push({cmd,args,text})}},
        on(event,fn){if(event==='close')queueMicrotask(()=>fn(0))}};
      return child;
    },
  },'privilegedHandlers');
  await handlers.synthesizeKoreanSpeech({text:'쇼핑백',kind:'word'});
  await handlers.synthesizeKoreanSpeech({text:'모니터',kind:'word'});
  await handlers.synthesizeKoreanSpeech({text:'쇼핑백 주세요.',kind:'sentence'});
  await handlers.synthesizeEnglishSpeech({text:'shopping bag'});
  assert.deepEqual(commands.map(c=>c.text),['쇼핑백이에요.','모니터예요.','쇼핑백 주세요.','shopping bag']);
  assert(commands.every(c=>c.cmd==='/opt/hatch/bin/tts'));
  assert(commands[0].args.includes('avocado_v2:MAI_03_ko_kr'));
  assert(commands[3].args.includes('en-US'));
  assert(!commands[3].args.includes('avocado_v2:MAI_03_ko_kr'));
});

test('English recognition rejects a wrong-language response without saving a photo, then retries',async t=>{
  const {call,ctx,files}=setup(t);
  const upload={...photo,...en};
  let card={...englishItem,english:'쇼핑백',example_en:'쇼핑백 주세요.'};
  ctx.inference.complete=async(_,options)=>options.schema.parse({items:[card]});
  assert(!(await call('analyzePhoto',upload)).ok);
  assert.equal(files.size,0);
  card=englishItem;
  assert((await call('analyzePhoto',upload)).ok);
  assert.equal((await call('analyzePhoto',{...upload,uploadId:'next'})).knownWordCount,1);
  const {words}=await call('listWords',{...en,query:'ʃɑ'});
  assert.equal(words.length,1);
  assert.equal(words[0].photoCount,2);
  assert.equal((await call('getHome')).totalWords,0);
});
