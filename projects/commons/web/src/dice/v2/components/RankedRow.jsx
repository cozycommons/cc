import React from 'react';
import { Switch } from './Primitives.jsx';

export default function RankedRow({ ranked, onChange }) {
  return (
    <div className="dv-list">
      <div className="dv-row">
        <div className="dv-row-body">
          <p className="dv-row-title">Ranked</p>
          <p className="dv-small">Counts toward everyone’s Elo</p>
        </div>
        <Switch label="Ranked" checked={ranked} onChange={onChange} />
      </div>
    </div>
  );
}
