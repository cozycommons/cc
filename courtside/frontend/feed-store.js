// Last good response per feed in IndexedDB, so a reopened app paints saved data
// before the network answers. Absent or failing storage just means no head start.
const NAME='courtside-feeds',STORE='feeds'
let opened=null
function open(idb){
 if(!idb)return Promise.resolve(null)
 opened??=new Promise(resolve=>{
  try{const request=idb.open(NAME,1);request.onupgradeneeded=()=>request.result.createObjectStore(STORE);request.onsuccess=()=>resolve(request.result);request.onerror=()=>resolve(null)}
  catch{resolve(null)}
 })
 return opened
}
export async function readFeed(url,idb=globalThis.indexedDB){
 const db=await open(idb)
 if(!db)return null
 return new Promise(resolve=>{try{const request=db.transaction(STORE).objectStore(STORE).get(url);request.onsuccess=()=>resolve(request.result??null);request.onerror=()=>resolve(null)}catch{resolve(null)}})
}
export async function writeFeed(url,data,idb=globalThis.indexedDB){
 const db=await open(idb)
 try{db?.transaction(STORE,'readwrite').objectStore(STORE).put(data,url)}catch{}
}
