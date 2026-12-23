import React from 'react';
import { Link, useLocation } from 'react-router-dom';
import AccountMenu from '../components/AccountMenu.jsx';
import { signInToCommons, useCommonsIdentity } from '../components/commonsIdentity.js';
import './arcade-sign-in.css';

const PROFILE_LINK = [{ label: 'Your arcade profile', to: '/arcade/profile' }];

export function ArcadeAccount() {
  return <div className="arcade-account-slot"><AccountMenu showName items={PROFILE_LINK} /></div>;
}

// Opens Google directly and returns to this exact page. The href covers new tabs and a failed start.
export function SignInLink({ className, children = 'Sign in' }) {
  const { pathname, search } = useLocation();
  const here = pathname + search;
  const href = '/account?next=' + encodeURIComponent(here);
  const start = (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    signInToCommons(here).catch(() => window.location.assign(href));
  };
  return <a className={className} href={href} onClick={start}>{children}</a>;
}

export function SignInGate({ title, children }) {
  return (
    <section className="arcade-sign-in" aria-labelledby="arcade-sign-in-title">
      <h2 id="arcade-sign-in-title">{title}</h2>
      <p>{children || 'Rooms, saves and your Cozy Fridge belong to your Cozy Commons account.'}</p>
      <SignInLink className="arcade-sign-in-button">Continue with Google</SignInLink>
      <p className="arcade-sign-in-note">
        Google asks which account to use, then you come back here. <Link to="/arcade">Play a classic game as a guest</Link>
      </p>
    </section>
  );
}

export function SignedOutGate(props) {
  return useCommonsIdentity().status === 'signed-out' ? <SignInGate {...props} /> : null;
}
