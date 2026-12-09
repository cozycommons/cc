import React,{useEffect,useId,useRef,useState} from 'react'
const DISMISS=72 // px dragged down before a release closes the sheet.
// Wabi's cc-dialog as a bottom sheet on phones and a right-hand panel from 900px: a native modal, so
// focus stays inside and Esc, the scrim or the grip drag closes it. Children stay mounted while
// closed, as the <details> they replace kept them, so static renders and tests still see them.
export function Sheet({open,onClose,title,labelledBy,closeLabel='Close',children}){const ref=useRef(null),drag=useRef(null),[dy,setDy]=useState(0),id=useId()
 useEffect(()=>{const d=ref.current;if(!d)return;if(open&&!d.open){setDy(0);d.showModal?.()}else if(!open&&d.open)d.close()},[open])
 const down=e=>{if(e.pointerType==='mouse'||e.target.closest('button'))return;drag.current=e.clientY;e.currentTarget.setPointerCapture?.(e.pointerId)},move=e=>{if(drag.current!==null)setDy(Math.max(0,e.clientY-drag.current))},up=()=>{if(drag.current===null)return;drag.current=null;if(dy>DISMISS)ref.current?.close();else setDy(0)}
 return <dialog ref={ref} className="cs-sheet" aria-labelledby={labelledBy||(title?id:undefined)} onClose={onClose} onClick={e=>{if(e.target===e.currentTarget)e.currentTarget.close()}} style={dy?{transform:`translateY(${dy}px)`,transition:'none'}:undefined}>
 <div className="cs-sheet-inner"><div className="cs-sheet-grip" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}><span aria-hidden="true"/>{title&&<h2 id={id} className="cs-sheet-title">{title}</h2>}<button type="button" className="cs-sheet-close" aria-label={closeLabel} onClick={()=>ref.current?.close()}>×</button></div>{children}</div></dialog>}
// A row that says what it opens, in place of a ▶ disclosure: a title, one line of what is inside, a
// count, then a chevron. A tap opens its content in a Sheet; closing returns focus to the row.
export function SheetRow({id,title,detail,meta,sheetTitle,className,children}){const [open,setOpen]=useState(false),row=useRef(null)
 return <><button type="button" id={id} ref={row} className={`cs-sheetrow${className?` ${className}`:''}`} aria-haspopup="dialog" onClick={()=>setOpen(true)}><span className="cs-sheetrow-text"><b>{title}</b>{detail&&<small>{detail}</small>}</span>{meta!=null&&meta!==''&&<small className="cs-sheetrow-meta">{meta}</small>}<span className="cs-sheetrow-chev" aria-hidden="true">›</span></button>
 <Sheet open={open} title={sheetTitle||title} onClose={()=>{setOpen(false);row.current?.focus?.()}}><div className="cs-sheet-body">{children}</div></Sheet></>}
