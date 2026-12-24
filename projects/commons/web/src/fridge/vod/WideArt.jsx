import React from 'react';
import DriveThumb from './DriveThumb.jsx';
import VodArt from './VodArt.jsx';

export default function WideArt({ wide, portrait, thumbIds, seed, title, width, onError, eager = false }) {
  if (!wide && portrait) {
    return (
      <div className="fridge-duo" aria-hidden="true">
        <img className="fridge-duo__wash" src={portrait} alt="" loading={eager ? 'eager' : 'lazy'} decoding="async" onError={onError} />
        <img className="fridge-duo__poster" src={portrait} alt="" loading={eager ? 'eager' : 'lazy'} decoding="async" />
      </div>
    );
  }
  return <DriveThumb src={wide} ids={thumbIds} width={width} fallback={<VodArt seed={seed} title={title} />} />;
}
