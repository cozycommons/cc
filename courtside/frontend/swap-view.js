// The API reviews saved proposals before any surface can display a move or its actions.
export const swapId=(step,side)=>step?.[side+'_id']??step?.[side]?.id
export const swapSkip=step=>step?.skip?.reason??null
export const reviewedCandidate=candidate=>!!candidate.path?.steps?.length&&candidate.path.steps.every(step=>!swapSkip(step))
