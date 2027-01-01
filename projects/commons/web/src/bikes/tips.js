// Lightweight, local NYC riding pro-tips from start/end coordinates:
// Manhattan one-way grid rules, protected avenues, Central Park loop direction,
// and East River bridge hints — no external routing API required.

const M_PER_DEG = 111320;

// Rough bounding helpers for NYC bike corridors (good enough for helpful hints).
function inManhattan(lat, lng) {
  return lat >= 40.700 && lat <= 40.878 && lng >= -74.020 && lng <= -73.910
    // Exclude Brooklyn/Queens east of the East River in lower/mid Manhattan.
    && !(lat < 40.745 && lng > -73.968)
    && !(lat < 40.715 && lng > -73.975);
}

function inManhattanGrid(lat, lng) {
  // 14th St (~40.736) to 110th St (~40.800)
  return inManhattan(lat, lng) && lat >= 40.734 && lat <= 40.802;
}

function inBrooklynOrQueens(lat, lng) {
  return (lat >= 40.620 && lat <= 40.785 && lng > -73.970 && lng <= -73.850)
    || (lat >= 40.660 && lat <= 40.712 && lng >= -74.018 && lng <= -73.965);
}

function nearCentralPark(lat, lng) {
  return lat >= 40.764 && lat <= 40.802 && lng >= -73.984 && lng <= -73.948;
}

function closestBridge(midLat) {
  if (midLat < 40.7066) return 'Brooklyn Bridge (dedicated bike lane on the roadway)';
  if (midLat < 40.7110) return 'Manhattan Bridge (north-side bike path)';
  if (midLat < 40.7360) return 'Williamsburg Bridge (dedicated bike path)';
  return 'Queensboro Bridge (north outer bike path)';
}

// Compute 1–2 short, practical NYC riding tips for a bike leg from `start` to `end`.
export function ridingTips(start, end) {
  if (!start || !end) return [];
  const k = Math.cos(((start.lat + end.lat) / 2) * (Math.PI / 180));
  // Manhattan's street grid is tilted ~29° clockwise from true north.
  const dx = (end.lng - start.lng) * M_PER_DEG * k;
  const dy = (end.lat - start.lat) * M_PER_DEG;
  const dist = Math.hypot(dx, dy);
  if (dist < 200) return [];

  const tips = [];
  const startMan = inManhattan(start.lat, start.lng);
  const endMan = inManhattan(end.lat, end.lng);
  const startBkQ = inBrooklynOrQueens(start.lat, start.lng);
  const endBkQ = inBrooklynOrQueens(end.lat, end.lng);

  // East River bridge crossing
  if ((startMan && endBkQ) || (startBkQ && endMan)) {
    const midLat = (start.lat + end.lat) / 2;
    tips.push(`East River crossing: closest path is the ${closestBridge(midLat)}.`);
  }

  // Manhattan avenue & crosstown one-way guidance
  if (startMan && endMan) {
    const rad = (29 * Math.PI) / 180;
    // Project onto Manhattan grid axes: `along` = uptown (+)/downtown (-), `cross` = east (+)/west (-)
    const along = dx * Math.sin(rad) + dy * Math.cos(rad);
    const cross = dx * Math.cos(rad) - dy * Math.sin(rad);
    const midLat = (start.lat + end.lat) / 2;
    const midLng = (start.lng + end.lng) / 2;

    if (Math.abs(along) >= 350) {
      const uptown = along > 0;
      const westSide = midLng < -73.993;
      const eastSide = midLng > -73.978;
      if (uptown) {
        const lanes = westSide
          ? '8th Ave, 10th Ave, or the Hudson River Greenway'
          : eastSide
            ? '1st Ave (protected), 3rd Ave, or Madison Ave'
            : '6th Ave or 8th Ave (both protected uptown)';
        tips.push(`Heading uptown: try ${lanes}.`);
      } else {
        const lanes = westSide
          ? '9th Ave, 7th Ave, or the Hudson River Greenway'
          : eastSide
            ? '2nd Ave (protected), Lexington Ave, or 5th Ave'
            : 'Broadway, 7th Ave, or 5th Ave (all southbound)';
        tips.push(`Heading downtown: try ${lanes}.`);
      }
    }

    const meaningfulCross = Math.abs(cross) >= 500 && (Math.abs(along) < 350 || Math.abs(cross) >= Math.abs(along) * 0.5);
    if (meaningfulCross && (inManhattanGrid(start.lat, start.lng) || inManhattanGrid(end.lat, end.lng))) {
      if (cross > 0) {
        tips.push('Going east: even-numbered streets run eastbound (14th, 23rd, 34th, 42nd & 57th are two-way).');
      } else {
        tips.push('Going west: odd-numbered streets run westbound (14th, 23rd, 34th, 42nd & 57th are two-way).');
      }
    }

    if (tips.length < 2 && (nearCentralPark(start.lat, start.lng) || nearCentralPark(end.lat, end.lng)) && midLat >= 40.764) {
      tips.push('Central Park loop is strictly counter-clockwise (East Drive north, West Drive south).');
    }
  }

  // Williamsburg / Greenpoint north-south tip
  if (startBkQ && endBkQ && start.lat >= 40.695 && start.lat <= 40.735 && end.lat >= 40.695 && end.lat <= 40.735) {
    if (Math.abs(dy) >= 350) {
      tips.push(dy > 0
        ? 'Williamsburg north: Kent Ave greenway is two-way; Berry St runs north (Bedford runs south).'
        : 'Williamsburg south: Bedford Ave runs south and Kent Ave greenway is two-way.');
    }
  }

  return tips.slice(0, 2);
}
