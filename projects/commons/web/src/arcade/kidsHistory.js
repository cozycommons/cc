import {useEffect, useRef} from 'react';
import {useLocation, useNavigate} from 'react-router-dom';

const MARK = 'kidsGame';

// Gives an open game its own history entry, so Back leaves the game and not the shelf. The entry follows `playing`
// in both directions: closing the game steps off it, and a leftover one (after a reload, or Forward) is stepped off too.
export function useGameEntry(playing, onBack) {
  const location = useLocation();
  const navigate = useNavigate();
  const marked = Boolean(location.state?.[MARK]);
  const wasMarked = useRef(marked);
  const leaving = useRef(false);
  const latest = useRef(null);
  latest.current = {location, navigate, onBack};

  useEffect(() => {
    const {location: here, navigate: go, onBack: back} = latest.current;
    const popped = wasMarked.current && !marked;
    wasMarked.current = marked;
    const ours = leaving.current && popped;
    if (popped) leaving.current = false;
    if (marked && !playing && !leaving.current) {
      leaving.current = true;
      go(-1);
    } else if (!marked && playing) {
      // Going forward again keeps the game's own entry. A new one without a tap is an entry browsers skip over.
      if (!popped || ours) go({pathname: here.pathname, search: here.search, hash: here.hash}, {state: {...here.state, [MARK]: true}});
      else if (!back()) go(1);
    }
  }, [marked, playing]);
}
