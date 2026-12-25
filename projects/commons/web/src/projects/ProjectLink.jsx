import React from 'react';
import { Link } from 'react-router-dom';

export default function ProjectLink({ href, ...props }) {
  if (href.startsWith('/') && window.location.hostname === 'chefs.cozycommons.dev') {
    return <a href={`https://cozycommons.dev${href}`} {...props} />;
  }
  return href.startsWith('/') ? <Link to={href} {...props} /> : <a href={href} {...props} />;
}
