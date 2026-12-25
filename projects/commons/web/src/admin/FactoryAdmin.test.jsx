import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import FactoryAdmin from './FactoryAdmin.jsx';
import { adminRequest } from './api.js';

vi.mock('./api.js', () => ({ adminRequest: vi.fn() }));

afterEach(() => { cleanup(); adminRequest.mockReset(); });

it.each([false, true])('reviews an imported proposal before submitting it (sensitive: %s)', async (sensitive) => {
  const operation = sensitive ? 'project_add_member' : 'people_search';
  const args = sensitive ? { project: 'chat', body: { email: 'invite@example.test', role: 'member' } } : { search: 'Synthetic' };
  const proposal = { grant_id: 'grant', operation, arguments: args };
  const dashboard = {
    grants: [{ id: 'grant', connection_id: 'dedicated-connection' }], requests: [],
    operations: {
      people_search: { path: '/users', query: ['search'], sensitive: false },
      project_add_member: { path: '/projects/{project}/members', query: [], body: true, sensitive: true },
    },
  };
  const receipt = { ...proposal, id: 'receipt', requested_by: 'human-admin', expires_at: '2099-01-01T00:00:00Z' };
  const writes = () => adminRequest.mock.calls.filter(([, options]) => options?.method === 'POST');
  adminRequest.mockImplementation(async (path, options) => {
    if (path === '/factory') return { ...dashboard };
    if (path === '/factory/requests') {
      expect(options.body).toEqual(proposal);
      const entry = { ...receipt, outcome: sensitive ? null : 200 };
      dashboard.requests = [entry];
      return entry;
    }
    if (path === '/factory/requests/receipt/approve') {
      const entry = { ...receipt, outcome: 200, approved_by: 'human-admin', approved_at: receipt.expires_at };
      dashboard.requests = [entry];
      return entry;
    }
    throw new Error(`Unexpected request ${path}`);
  });
  render(<FactoryAdmin onAccessLost={vi.fn()} />);
  fireEvent.change(await screen.findByLabelText('Proposal (JSON)'), { target: { value: JSON.stringify({ proposal }) } });
  fireEvent.click(screen.getByRole('button', { name: 'Review proposal' }));
  expect(screen.getByText((_, element) => element?.tagName === 'PRE' && element.textContent === JSON.stringify(args, null, 2))).toBeVisible();
  expect(writes()).toHaveLength(0);
  const submit = screen.getByRole('button', { name: sensitive ? 'Queue proposal for confirmation' : 'Run proposed operation' });
  expect(submit).toHaveAttribute('data-agent-confirm');
  fireEvent.click(submit);
  expect(await screen.findByRole('status')).toHaveTextContent(sensitive ? 'awaiting confirmation' : 'HTTP 200');
  expect(writes()).toHaveLength(1);
  if (!sensitive) return;
  const details = (await screen.findByText(/project add member — pending/)).closest('details');
  details.open = true;
  const confirm = within(details).getByRole('button', { name: 'Approve and execute' });
  expect(details).toHaveTextContent('invite@example.test');
  expect(confirm).toHaveAttribute('data-agent-confirm');
  fireEvent.click(confirm);
  expect(await screen.findByText(/project add member — HTTP 200/)).toBeInTheDocument();
  expect(writes().map(([path]) => path)).toEqual(['/factory/requests', '/factory/requests/receipt/approve']);
});
