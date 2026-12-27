import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempDisposableSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { drizzle } from 'drizzle-orm/sqlite-proxy';
import { migrate } from 'drizzle-orm/sqlite-proxy/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';

const migrationsFolder = fileURLToPath(new URL('../drizzle/',import.meta.url));
const script = fileURLToPath(new URL('../tools/legacy-migrations.mjs',import.meta.url));
const migrations = readMigrationFiles({migrationsFolder});
for (const [n, timestamp, legacy] of [[0],[1,0,true],[2],[3],[4],[5],[6],[7],[7,1798380000000],[8,1798379000000,true],[8],[9],[10]]) {
  test('migrate from ' + n + ' @ ' + (timestamp || 'standard') + ' then reopen', async t => {
    const temp = legacy ? mkdtempDisposableSync(join(tmpdir(),'muse-legacy-')) : null;
    const path = temp ? join(temp.path,'snapshot.sqlite') : ':memory:';
    const db = new DatabaseSync(path);
    t.after(() => { db.close(); temp?.remove(); });
    db.exec('CREATE TABLE __drizzle_migrations(id SERIAL PRIMARY KEY,hash text NOT NULL,created_at numeric)');
    for (const [i,m] of migrations.slice(0,n).entries()) {
      m.sql.forEach(q=>db.exec(q));
      db.prepare('INSERT INTO __drizzle_migrations(hash,created_at) VALUES(?,?)').run(m.hash,(i===n-1 && timestamp)||m.folderMillis);
    }
    if(n===1)db.exec("INSERT INTO entries(text,created_at) VALUES('keep',1)");
    if(n>=2)db.exec("INSERT INTO photos(blob_key,width,height,created_at) VALUES('keep',1,1,1)");
    if(n===9)db.exec(`INSERT INTO words(korean,korean_key,chinese,romanization,example_ko,example_zh,
      review_count,stability,next_review_at,created_at,sticker_blob_key) VALUES('컵','컵','杯子','keop','','',7,21,42,1,'keep.png');
      INSERT INTO word_anchors(word_id,photo_id,x,y,created_at) VALUES(1,1,20,30,1)`);
    let folder=migrationsFolder;
    if (temp) {
      const before=readFileSync(path);
      folder=join(temp.path,'prepared');
      execFileSync(process.execPath,[script,path,folder]);
      assert.deepEqual(readFileSync(path),before);
    }
    const proxy=drizzle(async(sql,params,method)=>{
      const stmt=db.prepare(sql); stmt.setReturnArrays(true);
      if(method==='run'){stmt.run(...params);return {rows:[]}}
      return {rows:stmt.all(...params)};
    });
    for (const dir of [folder,migrationsFolder]) {
      await migrate(proxy,async list=>{
        for(const q of list)db.exec(q);
      },{migrationsFolder:dir});
    }
    assert.equal(db.prepare('SELECT count(*) n FROM __drizzle_migrations').get().n,10);
    if(n>=2)assert.equal(db.prepare('SELECT language FROM photos').get().language,'ko');
    if(n===9)assert.equal(db.prepare(`SELECT count(*) n FROM words w JOIN word_anchors a ON w.id=a.word_id
      WHERE w.language='ko' AND korean_key='컵' AND review_count=7 AND stability=21 AND next_review_at=42
      AND sticker_blob_key='keep.png' AND a.photo_id=1`).get().n,1);
    assert.equal(db.prepare('SELECT count(*) n FROM photos WHERE upload_id IS NULL').get().n,Number(n>=2));
    if(n===1)assert.equal(db.prepare('SELECT text FROM entries').get().text,'keep');
    db.prepare('SELECT origin_photo_id FROM words').all();
  });
}
