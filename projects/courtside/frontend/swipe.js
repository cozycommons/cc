// Horizontal swipes move between views: the main tabs, and across League's matchup
// cards in their League order. Swipe right from a matchup, Settings or About goes back.
import {leagueRows} from './league-view.js'
import {matchupHref} from './matchup-navigation.js'
export const MIN_DISTANCE=70
// Clearly sideways, so vertical scrolling never navigates.
export const isSwipe=(dx,dy)=>Math.abs(dx)>=MIN_DISTANCE&&Math.abs(dx)>2*Math.abs(dy)
export function swipeTarget(route,dx,simulation){
 const left=dx<0
 if(route.view==='Home')return left?'#/plan':null
 if(route.view==='Plan')return left?'#/league':'#/home'
 if(route.view==='League')return left?'#/pundits':'#/plan'
 if(route.view==='Pundits')return left?null:'#/league'
 if(route.view==='Matchup'){
  const keys=simulation?leagueRows(simulation).map(r=>r.key):[],i=keys.indexOf(route.key)
  if(i<0)return left?null:'#/league'
  if(left)return i+1<keys.length?matchupHref(route.week,keys[i+1]):null
  return i>0?matchupHref(route.week,keys[i-1]):'#/league'
 }
 return left?null:'#/home'
}
// Gestures that start in a sheet or a form control stay theirs. The touch pager pages the main tabs
// natively, so this handler leaves it alone rather than paging twice.
export function ownsGesture(target){
 for(let el=target;el&&el.nodeType===1;el=el.parentElement)if(el.matches('input,select,textarea,.cs-sheet,.cs-pager,[data-noswipe]'))return true
 return false
}
// Sideways scrollers under the touch, with their offsets. One that moved during the gesture used it;
// one already at its edge hands the swipe on.
export function sidewaysScrollers(target){
 const found=[]
 for(let el=target;el&&el.nodeType===1;el=el.parentElement)if(el.scrollWidth>el.clientWidth+1&&['auto','scroll'].includes(getComputedStyle(el).overflowX))found.push([el,el.scrollLeft])
 return found
}
export const scrolledSideways=scrollers=>scrollers.some(([el,left])=>Math.abs(el.scrollLeft-left)>1)
