import React from 'react';
import {showKidsRetry} from './kidsRetry.js';
import {stampFor} from './perf/incident.js';
import {sender} from './perf/perfClient.js';
import {reloadFresh} from './chunkRecovery.js';

export function KidsOpening({incident}) {
  const root = React.useRef(null);
  React.useLayoutEffect(() => {
    showKidsRetry(root.current, incident && stampFor(incident).compact, () => {
      sender.emit({trace: incident.trace, stage: 'chunk', status: 'retry', error_class: incident.errorClass, surface: 'commons'});
      void reloadFresh();
    }, incident?.errorClass === 'offline');
  }, [incident]);
  return <div role={incident ? 'alert' : 'status'} ref={root} />;
}
