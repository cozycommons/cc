// Source flags describe provenance; they do not change prospective evidence weights.
export function creatorLabel(take){const name=take.creator?.startsWith('Locked On')?'Locked On':take.creator;return `${name}${take.source_labels?.length?` (${take.source_labels.join(', ')})`:''}`}

export function sentimentText(sentiment){
 if(!sentiment)return ''
 const sides=[['hyped',sentiment.hype],['sold',sentiment.sell]].filter(([,creators])=>creators.length)
 return sides.map(([label,creators])=>`${creators.length} ${label} (${creators.map(c=>c.creator+(c.unlisted?' · unlisted':'')).join(', ')})`).join(' · ')
}
