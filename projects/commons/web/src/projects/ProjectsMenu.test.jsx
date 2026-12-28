import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import SiteHeader from '../components/SiteHeader.jsx';

function openMenu(props) {
  render(<MemoryRouter initialEntries={['/bikes']}><SiteHeader product="Bikes" to="/bikes" {...props} /></MemoryRouter>);
  const trigger = screen.getByRole('button', { name: 'All projects' });
  fireEvent.click(trigger);
  return trigger;
}

describe('projects menu', () => {
  it('reaches another project from a product page and closes after choosing it', async () => {
    openMenu();
    const trips = await screen.findByRole('link', { name: 'Trips' });
    expect(trips).toHaveAttribute('href', '/trips');
    expect(screen.getByRole('link', { name: 'Sprout' })).toHaveAttribute('href', 'https://sprout.cozycommons.dev');
    expect(screen.queryByRole('link', { name: 'Cozy Apps directory' })).not.toBeInTheDocument();
    fireEvent.click(trips);
    expect(screen.queryByRole('navigation', { name: 'All projects' })).not.toBeInTheDocument();
  });

  it('closes on Escape and returns focus to its button', async () => {
    const trigger = openMenu();
    await screen.findByRole('link', { name: 'Trips' });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('navigation', { name: 'All projects' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('cannot leave the page while the product is busy', () => {
    expect(openMenu({ productDisabled: true })).toBeDisabled();
    expect(screen.queryByRole('navigation', { name: 'All projects' })).not.toBeInTheDocument();
  });
});
