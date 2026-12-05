/* What the PR changes: a Node script run in the PrBox comparing the downloaded repo with the changed one. */
/** Lists what changed between two folders: [{ path, status: 'added'|'modified'|'deleted', content?, plus, minus }]. Run in the box. */
export const DIFF_SCRIPT = `
const fs=require('fs'),p=require('path');const [a,b]=process.argv.slice(1);
const skip=new Set(['node_modules','.next','.git','dist','build','.turbo','.vercel','coverage']);
const walk=(root,d='',out=new Map())=>{for(const e of fs.readdirSync(p.join(root,d),{withFileTypes:true})){if(skip.has(e.name))continue;const r=d?d+'/'+e.name:e.name;
if(e.isDirectory())walk(root,r,out);else if(e.isFile())out.set(r,fs.readFileSync(p.join(root,r)));}return out;};
const A=walk(a),B=walk(b),out=[];const lines=(buf)=>buf.toString('utf8').split('\\n');
const count=(x,y)=>{const m=new Map();for(const l of x)m.set(l,(m.get(l)||0)+1);let gone=0;for(const l of y){const n=m.get(l)||0;if(n)m.set(l,n-1);else gone++;}return gone;};
for(const [k,v] of B){const o=A.get(k);if(o&&o.equals(v))continue;if(/(^|\\/)(package-lock\\.json|yarn\\.lock|pnpm-lock\\.yaml)$/.test(k)&&!o)continue;
const text=!v.includes(0);out.push({path:k,status:o?'modified':'added',content:text?v.toString('utf8'):null,plus:text?count(o?lines(o):[],lines(v)):0,minus:text&&o?count(lines(v),lines(o)):0});}
for(const k of A.keys())if(!B.has(k))out.push({path:k,status:'deleted',plus:0,minus:lines(A.get(k)).length});
process.stdout.write(JSON.stringify(out));`;
