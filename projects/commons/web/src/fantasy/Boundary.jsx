import React from 'react';

export default class Boundary extends React.Component {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <p className="fx-status" role="alert">{this.props.message || 'Predictions unavailable.'}</p> : this.props.children; }
}
