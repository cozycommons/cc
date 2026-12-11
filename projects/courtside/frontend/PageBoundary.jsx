import React from 'react'
export default class PageBoundary extends React.Component {
  state={failed:false}
  static getDerivedStateFromError(){return {failed:true}}
  render(){return this.state.failed?<section className="cs-card" role="alert"><h2>Unavailable</h2><button onClick={()=>this.setState({failed:false})}>Retry</button></section>:this.props.children}
}
