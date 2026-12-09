import React from 'react';

export default function ChatAlert({ children, className }) {
  return <p className={className} role="alert">{children}</p>;
}
