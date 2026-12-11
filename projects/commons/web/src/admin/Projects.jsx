import React from 'react';
import { Badge, Button, Card } from '@/components/ui';
import Apps from './Apps.jsx';
import ProjectAccess from './ProjectAccess.jsx';

const projects = [
  ['Cozy Dice', '/dice', 'Open to Commons accounts. Manage Commons roles in People and game settings in Dice.'],
  ['Cozy Trips', '/trips', 'Share an invite link from each trip to grant access.'],
  ['Cozy Arcade', '/arcade', 'Share a room invite link for each match.'],
  ['Cozy Beli', '/account', 'Connect your personal Beli account in Account settings.'],
  ['Cozy Bikes', '/bikes', 'Public access to bike routes and tools.'],
  ['Cozy Chefs', '/chefs', 'Planners are public. Sign in to save cook logs.'],
  ['Crowdset', '/crowdset', 'Public access with admin tools in Crowdset.'],
  ['Fantasy', '/fantasy', 'Link your personal ESPN account in Fantasy.'],
  ['Floor Planner', '/floor-planner', 'Sign in to open your floor planning workspace.'],
];

export default function Projects({ project, onSelect, peopleLink, onAccessLost }) {
  return <section className="admin-projects" aria-labelledby="admin-projects-title">
    <h2 id="admin-projects-title">Projects</h2>
    <div className="admin-featured">
      <Button variant="outline" aria-pressed={project === 'chat'} onClick={() => onSelect('chat')}>
        Cozy Chat <Badge variant="accent">Invite-only</Badge>
      </Button>
    </div>
    {project === 'chat' && <ProjectAccess project="chat" title="Cozy Chat access" description="Manage who can sign in to Cozy Chat." onAccessLost={onAccessLost} peopleLink={peopleLink} />}
    <Apps project={project} onSelect={onSelect} onAccessLost={onAccessLost} />
    <section className="admin-overview" aria-labelledby="admin-commons-projects">
      <h3 id="admin-commons-projects">All Commons Projects</h3>
      <div className="admin-overview-grid">
        {projects.map(([name, path, description]) => <Card className="admin-panel" key={path}>
          <h4>{name}</h4>
          <p>{description}</p>
          <a className="admin-action-link" href={path} aria-label={`Open ${name}`}>Open project ↗</a>
        </Card>)}
      </div>
    </section>
  </section>;
}
