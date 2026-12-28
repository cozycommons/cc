import React from 'react';
import { formatBytes } from './fridgeContent.js';

const STATES = { cold: 'Cold', queued: 'Queued', filling: 'Thawing', hot: 'Hot' };

export function memberStateLabel(member) {
  const label = STATES[member.state] || member.state;
  if (member.state === 'filling' && member.size > 0 && member.bytes_ready > 0) {
    const pct = Math.min(99, Math.floor((member.bytes_ready / member.size) * 100));
    return `${label} (${pct}%)`;
  }
  return label;
}

const LibraryFiles = React.memo(function LibraryFiles({
  item,
  members,
  videoCount,
  currentPath,
  onOpenMember,
  next,
  onLoadMore,
}) {
  const caption = item.kind === 'media' && videoCount > 1
    ? `${videoCount} videos · ${item.member_count} files`
    : `${item.member_count} ${item.member_count === 1 ? 'file' : 'files'}`;

  return (
    <div className="cc-fridge-table-wrap">
      <table className="cc-fridge-table">
        <caption className="cc-account-muted">{caption}</caption>
        <thead>
          <tr>
            <th scope="col">File</th>
            <th scope="col" className="cc-fridge-num">Size</th>
            <th scope="col">State</th>
            <th scope="col"><span className="cc-fridge-visually-hidden">Open</span></th>
          </tr>
        </thead>
        <tbody>
          {members.map((member) => (
            <tr key={member.path} aria-current={member.path === currentPath || undefined}>
              <td className="cc-fridge-path">{member.path}</td>
              <td className="cc-fridge-num">{formatBytes(member.size)}</td>
              <td>{memberStateLabel(member)}{member.pinned ? ' · Pinned' : ''}</td>
              <td>
                {item.kind === 'media' && (
                  <button
                    type="button"
                    className="cc-button cc-button--ghost"
                    aria-label={`Open ${member.path}`}
                    onClick={() => onOpenMember(member)}
                  >
                    Open
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {next && (
        <button type="button" className="cc-button cc-button--ghost" onClick={() => onLoadMore(next)}>
          Show more files
        </button>
      )}
    </div>
  );
});

export default LibraryFiles;
