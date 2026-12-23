// 离线使用内存 SQLite 和真实迁移 SQL，模拟 Sites D1 的 primary 会话；不访问云端数据库。
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
export function memoryDB(){
  const db=new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../drizzle/0000_research_choices.sql',import.meta.url),'utf8'));
  return {
    withSession(mode){assert.equal(mode,'first-primary');return this},
    prepare(sql){
      return {bind(...values){return {async first(){
        return db.prepare(sql).get(...values)??null;
      }}}};
    },
    reset:()=>db.exec('DELETE FROM research_choices'),
    expire:()=>db.exec('UPDATE research_choices SET expires=0'),
    rows:()=>db.prepare('SELECT * FROM research_choices').all(),
  };
}
