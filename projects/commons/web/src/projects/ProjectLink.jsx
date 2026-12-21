import React from 'react';
import { Link } from 'react-router-dom';

export default function ProjectLink({ href, ...props }) {
  return href.startsWith('/') ? <Link to={href} {...props} /> : <a href={href} {...props} />;
}
