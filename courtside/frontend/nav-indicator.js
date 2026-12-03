// The header's tab underline follows the touch pager: progress 0 is Home, 1 is League, and values
// between are a swipe in flight. The underline slides between the two tab boxes; the tab text turns
// ink at the midpoint, the same point where a released swipe settles.
export function pagerProgress(scrollLeft,width,count){
 if(!(width>0))return 0
 return Math.min(count-1,Math.max(0,scrollLeft/width))
}
export function indicator(progress,boxes){
 const i=Math.min(boxes.length-1,Math.max(0,Math.floor(progress))),j=Math.min(boxes.length-1,i+1),t=progress-i
 const lerp=(a,b)=>a+(b-a)*t
 return {left:lerp(boxes[i].left,boxes[j].left),width:lerp(boxes[i].width,boxes[j].width)}
}
export const activeTab=progress=>Math.round(progress)
