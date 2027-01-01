import React from 'react';
import { Link } from 'react-router-dom';
import { onStandaloneApp } from './standaloneApp.js';

export default function ProjectLink({ href, ...props }) {
  if (href.startsWith('/') && onStandaloneApp()) {
    return <a href={`https://cozycommons.dev${href}`} {...props} />;
  }
  return href.startsWith('/') ? <Link to={href} {...props} /> : <a href={href} {...props} />;
}
