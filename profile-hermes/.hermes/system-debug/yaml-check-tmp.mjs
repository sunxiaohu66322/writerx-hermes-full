import fs from 'node:fs';
import YAML from 'file:///F:/Users/Administrator/AppData/Roaming/WriterX%20Hermes/dsh-home/profiles/hermes/node_modules/yaml/dist/index.js';
const text=fs.readFileSync(process.argv[2],'utf8');
try{ const doc=YAML.parseDocument(text); if(doc.errors.length){ console.log('YAML ERROR: '+doc.errors.map(e=>e.message).join('; ')); process.exit(1);} const arr=doc.toJS(); console.log('YAML OK, blocks='+(Array.isArray(arr)?arr.length:-1)); }
catch(e){ console.log('PARSE FAIL: '+e.message); process.exit(1); }
