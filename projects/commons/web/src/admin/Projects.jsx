import React from 'react';
import { ChevronLeft } from 'lucide-react';
import { Button } from '@/components/ui';
import Apps, { AppRow } from './Apps.jsx';
import ProjectAccess from './ProjectAccess.jsx';

export default function Projects({ project, onSelect, peopleLink, onAccessLost }) {
  const back = <Button variant="ghost" className="admin-back" onClick={() => onSelect(null)}><ChevronLeft aria-hidden="true" />All apps</Button>;
  if (project === 'chat') return <section className="admin-projects" aria-label="Apps">
    {back}
    <ProjectAccess project="chat" title="Cozy Chat" description="Only admins and people you invite can sign in." onAccessLost={onAccessLost} peopleLink={peopleLink} />
  </section>;
  return <section className="admin-projects" aria-label="Apps">
    <Apps project={project} onSelect={onSelect} onAccessLost={onAccessLost} back={back}
      first={<AppRow name="Cozy Chat" details="Invite only" onOpen={() => onSelect('chat')} />} />
  </section>;
}
