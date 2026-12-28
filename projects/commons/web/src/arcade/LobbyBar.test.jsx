import React from 'react';
import {cleanup, render, screen} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach, expect, it, vi} from 'vitest';
import LobbyBar from './LobbyBar.jsx';

vi.mock('./ArcadeSignIn.jsx', () => ({ArcadeAccount: () => null}));
afterEach(cleanup);

it.each(['a'.repeat(64), 'invalid', ''])('keeps only valid preview digests on All Games (%s)', digest => {
  render(<MemoryRouter initialEntries={['/arcade?game=halo-ce&v=' + digest]}><LobbyBar title="Lobby" /></MemoryRouter>);
  expect(screen.getByRole('link', {name: /All Games/})).toHaveAttribute('href',
    digest.length === 64 ? '/arcade?v=' + digest : '/arcade');
});
