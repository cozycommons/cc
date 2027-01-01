import { Sprite } from '../sousvide/Sprites.jsx';
import { calendarUrl } from '../sousvide/SousVideApp.jsx';

// Alarms from the phone's own calendar, which ring with the page closed.
export default function AlarmLink({ startedAt, moments, early, children = 'Set alarms in my calendar' }) {
  return <a className="sv-key sv-key--quiet sv-when__alarm" href={calendarUrl(startedAt, moments, early)}>
    <Sprite name="bell" scale={2} />{children}</a>;
}
