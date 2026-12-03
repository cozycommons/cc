export function packageQuery(partner, give, get) {
  return new URLSearchParams({partner:String(partner),give:give.join(','),get:get.join(',')}).toString()
}
export function togglePiece(ids, id) { return ids.includes(id) ? ids.filter(x=>x!==id) : ids.length < 3 ? [...ids,id] : ids }
