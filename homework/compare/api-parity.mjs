// Однакові запити на запис до оригіналу і переписаної версії; порівнюються статус і тіло.
const [A,B]=[process.env.OLD_URL??'http://localhost:5420',process.env.NEW_URL??'http://localhost:4300'];
const req=async(b,p,o={})=>{const r=await fetch(b+p,{redirect:'manual',...o});const t=await r.text();let j;try{j=JSON.parse(t)}catch{j=t.slice(0,200)}return{status:r.status,body:j,cookie:r.headers.get('set-cookie')}};
const J={'content-type':'application/json'};
const cases=[
 ['POST','/api/tasks',{}],['POST','/api/tasks',{title:'   '}],['POST','/api/tasks',{title:'A',status:'bad',priority:'x'}],
 ['POST','/api/tasks',{title:'A',due_date:'2026-02-30'}],['POST','/api/tasks',{title:'  Пробіли  ',description:'  d  ',priority:'low',due_date:'2026-03-01'}],
 ['POST','/api/tasks',{title:'x'.repeat(300)}],['POST','/api/tasks',{title:123}],['POST','/api/tasks',{title:'мін',due_date:''}],['POST','/api/tasks',{title:'null',due_date:null,description:null}],
 ['POST','/api/tasks','{broken'],['POST','/api/tasks',[]],
 ['PATCH','/api/tasks/1',{}],['PATCH','/api/tasks/1',{status:'open'}],['PATCH','/api/tasks/1',{title:''}],['PATCH','/api/tasks/1',{due_date:null}],['PATCH','/api/tasks/1',{description:'нове\nдва'}],
 ['PATCH','/api/tasks/1',{id:77,created_at:'2020-01-01'}],['PATCH','/api/tasks/999999',{title:'z'}],['PATCH','/api/tasks/abc',{title:'z'}],['PATCH','/api/tasks/2',{priority:'HIGH'}],['PATCH','/api/tasks/1','{broken'],
 ['GET','/api/tasks/1'],['GET','/api/tasks'],['GET','/api/tasks/01'],['GET','/api/tasks/99999999999999'],
 ['POST','/api/auth/login',{}],['POST','/api/auth/login',{email:'admin@example.test'}],['POST','/api/auth/login',{email:'ADMIN@example.test',password:'secret'}],['POST','/api/auth/login','{broken'],['POST','/api/auth/logout'],
];
const norm=v=>JSON.stringify(v,(k,x)=>k==='created_at'&&typeof x==='string'&&x>'2026-02'?'<now>':x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.entries(x).sort(([a],[b])=>a<b?-1:1)):x);
const ck={};for(const b of [A,B]){const r=await req(b,'/api/auth/login',{method:'POST',headers:J,body:JSON.stringify({email:'admin@example.test',password:'secret'})});ck[b]=r.cookie.split(';')[0]}
let bad=0;
for(const auth of [true,false])for(const [m,p,d] of cases){const go=b=>req(b,p,{method:m,headers:{...(d!==undefined?J:{}),...(auth?{cookie:ck[b]}:{})},body:d===undefined?undefined:typeof d==='string'?d:JSON.stringify(d)});
 const [a,b]=[await go(A),await go(B)];const ok=a.status===b.status&&norm(a.body)===norm(b.body);if(!ok)bad++;
 console.log(`${ok?'OK  ':'DIFF'} ${auth?'сесія':'анонім'} ${m} ${p} ${JSON.stringify(d)?.slice(0,70)??''} -> ${a.status}/${b.status}`+(ok?'':`\n   оригінал: ${norm(a.body).slice(0,250)}\n   нове:     ${norm(b.body).slice(0,250)}`))}
console.log(`разом ${cases.length*2}, розбіжностей ${bad}`);
process.exit(bad===0?0:1);
