# Smart Home Floor-Plan Agent Guide

How an AI agent (using a browser, floor-plan image, room photos, or a future AR / RoomPlan scan) finds an apartment floor plan, converts it into Cozy Smart Home **Layout JSON v2**, and imports it into `/smart-home`.

> **Privacy rule:** Keep real building names, street addresses, unit numbers, and personal apartment photos out of the public `cozycommons/cc` repository. Save private JSON files in a private repo or directly to the user's signed-in Cozy Commons account (`PUT /smart-home/profile`).

---

## 1. Finding a floor plan with a browser

When a user asks an agent to find a unit (for example, *"Find the F line at [Building] in Brooklyn"*):

1. **Prefer primary sources in order:**
   - The building's official availability or floor-plans page.
   - StreetEasy, Zillow, or Compass listings for that exact line (check past/rented listings on the same vertical line if the user's exact floor isn't active—many towers reuse one plan across a stack of floors, e.g. `10F–36F`).
   - Broker building profiles that bundle the building's floor-plan sheets.
2. **Respect anti-bot gates:** Never try to bypass CAPTCHAs or bot challenges. If a site blocks automated fetches, use the user's visible browser session (when asked) or ask the user for a screenshot of the floor plan.
3. **Confirm the match:** Verify bed/bath count, rough square footage, and stack label (e.g. `"Residence 10 - 36F"`) before converting.

---

## 2. Converting a floor plan into Layout JSON v2

All coordinates live on a single **`0..100` × `0..100`** canvas with the origin `(0, 0)` at the **top-left**:

- **Orientation:** Rotate the drawing if needed so the **main exterior window wall sits along the top (`north`) or left (`west`) edge**, because the isometric cutaway draws full walls on the north and west edges and opens the south and east edges so you can see inside every room.
- **Scale & proportions:** Read labeled room dimensions (e.g., `Bedroom 11'0" × 14'0"`, `Living 12'0" × 18'8"`) to preserve real aspect ratios. Let adjacent rooms share exact boundary coordinates (`bedroom.x + bedroom.w === living_room.x`) so walls meet cleanly without gaps.
- **Small alcoves/closets:** Fold walk-in closets or washer/dryer alcoves into their adjacent rectangular room (or give them their own small room if the user wants sensors inside them).
- **Furniture & devices:** Place major pieces (bed, sofa, desk, kitchen island, tub, vanity, fridge) using the same `0..100` coordinates, and place lamps, PTACs, speakers, and sensors in `device_pins`.

### Schema reference (version 2)

```json
{
  "version": 2,
  "rooms": [
    {
      "id": "bedroom",
      "name": "Bedroom",
      "x": 0,
      "y": 0,
      "w": 36,
      "h": 66,
      "windows": ["north"]
    },
    {
      "id": "living_room",
      "name": "Living Room",
      "x": 36,
      "y": 0,
      "w": 40,
      "h": 66,
      "windows": ["north"]
    },
    {
      "id": "bathroom",
      "name": "Bathroom",
      "x": 0,
      "y": 66,
      "w": 24,
      "h": 34,
      "windows": []
    },
    {
      "id": "entry",
      "name": "Entry",
      "x": 24,
      "y": 66,
      "w": 22,
      "h": 34,
      "windows": []
    },
    {
      "id": "kitchen",
      "name": "Kitchen",
      "x": 46,
      "y": 66,
      "w": 30,
      "h": 34,
      "windows": []
    }
  ],
  "furniture": [
    { "id": "bed-1", "type": "bed", "room": "bedroom", "x": 7, "y": 14, "w": 20, "h": 28, "rotation": 0 },
    { "id": "nightstand-1", "type": "nightstand", "room": "bedroom", "x": 28, "y": 16, "w": 6, "h": 7, "rotation": 0 },
    { "id": "sofa-1", "type": "sofa", "room": "living_room", "x": 46, "y": 14, "w": 22, "h": 11, "rotation": 0 },
    { "id": "coffee-1", "type": "coffee_table", "room": "living_room", "x": 50, "y": 30, "w": 14, "h": 8, "rotation": 0 },
    { "id": "desk-1", "type": "desk", "room": "living_room", "x": 38, "y": 36, "w": 8, "h": 20, "rotation": 0 },
    { "id": "island-1", "type": "island", "room": "kitchen", "x": 54, "y": 72, "w": 14, "h": 7, "rotation": 0 }
  ],
  "device_pins": {
    "switch.office_light": { "x_pct": 41, "y_pct": 44 },
    "switch.living_room_corner_lamp": { "x_pct": 70, "y_pct": 16 },
    "climate.living_ptac": { "x_pct": 56, "y_pct": 5 },
    "climate.bedroom_ptac": { "x_pct": 18, "y_pct": 5 }
  }
}
```

### Field limits & allowed values

| Field | Rules |
| --- | --- |
| `rooms` | 1–20 rooms. Unique `id` (≤48 chars), `name` (≤60 chars), numeric `x, y ∈ [0, 100)`, `w, h ∈ [4, 100]`. |
| `rooms[].windows` | Optional array of `"north"`, `"west"`, `"east"`, `"south"`. Omitting it defaults north-edge rooms to `["north"]`. |
| `furniture` | Optional, up to 60 items. Unique `id`, numeric `x, y ∈ [0, 100)`, `w, h ∈ [1, 100]`, optional `room` and `label`. |
| `furniture[].type` | `sofa`, `coffee_table`, `desk`, `chair`, `bed`, `nightstand`, `kitchen_counter`, `island`, `fridge`, `dining_table`, `vanity`, `tub`, `console`, `plant`, `rug`. |
| `furniture[].rotation` | `0`, `90`, `180`, or `270` degrees clockwise (`90` and `270` swap rendered width and depth). |
| `device_pins` | Optional map of `entity_id → { x_pct, y_pct }` in `[0, 100]`. |

---

## 3. Agentic editing & importing (MCP, CLI, WebMCP, and GUI)

Agents and scripts do **not** need a GUI to inspect, rearrange, or import layouts—there are four first-class ways to edit the exact same v2 schema:

### A. Cozy Commons MCP (`/mcp`, recommended for remote/chat agents)

Connect the Cozy Commons MCP at `https://api.cozycommons.dev/mcp` and call `enable_project("smart-home")`. Four OAuth-scoped tools act directly on your signed-in account:

| Tool | Scope | What it does |
| --- | --- | --- |
| `smart_home_get_state` | `commons:read` | Reads your saved `layout`, `device_pins`, latest snapshot, and `room_summary`. |
| `smart_home_describe_layout_schema` | `commons:read` | Returns the machine-readable v2 schema, furniture defaults, and atomic operation specs. |
| `smart_home_set_layout` | `commons:edit` | Replaces your full `layout` (and optionally `device_pins` and `name`) in one validated write. |
| `smart_home_edit_layout` | `commons:edit` | Applies 1–100 atomic edits (`upsert_room`, `remove_room`, `upsert_furniture`, `remove_furniture`, `set_pin`, `remove_pin`) without rewriting the whole file. |

Example atomic rearrangement call:

```json
{
  "operations": [
    { "op": "upsert_furniture", "furniture": { "id": "sofa-1", "x": 42, "y": 20, "rotation": 90 } },
    { "op": "upsert_furniture", "furniture": { "id": "plant-1", "type": "plant", "room": "living_room", "x": 64, "y": 10 } },
    { "op": "set_pin", "entity_id": "switch.living_room_corner_lamp", "x_pct": 66, "y_pct": 16 }
  ]
}
```

### B. Local & remote CLI (`scripts/smart-home-cli.py`)

Stdlib-only Python CLI sharing the exact backend validator and atomic operation engine—ideal for coding agents editing a private `apartment-layout.json` in a local repo or scripting batch changes:

```bash
# Inspect schema or validate a private layout file
python3 scripts/smart-home-cli.py schema
python3 scripts/smart-home-cli.py validate /path/to/apartment-layout.json
python3 scripts/smart-home-cli.py show /path/to/apartment-layout.json

# Rearrange rooms, furniture, and smart device pins atomically
python3 scripts/smart-home-cli.py set-furniture /path/to/apartment-layout.json --id sofa-1 --x 42 --y 20 --rotation 90
python3 scripts/smart-home-cli.py set-pin /path/to/apartment-layout.json switch.office_light --x 40 --y 44
echo '[{"op":"upsert_furniture","furniture":{"id":"plant-1","type":"plant","x":64,"y":10}}]' \
  | python3 scripts/smart-home-cli.py apply-ops /path/to/apartment-layout.json --ops-file -

# Pull from or push to your signed-in Cozy Commons profile (token via env var only)
COZY_COMMONS_TOKEN=... python3 scripts/smart-home-cli.py push /path/to/apartment-layout.json
```

### C. Browser WebMCP & GUI

1. **WebMCP:** When `/smart-home` is open in a WebMCP-capable browser, call `import_smart_home_layout` with the v2 JSON object. It validates, applies immediately, persists to `localStorage`, and saves to the signed-in user's account (`PUT /smart-home/profile`).
2. **Paste or file import:** Click **Edit layout** on `/smart-home`, then **Import JSON** (file) or **Paste JSON** (clipboard), adjust visually, and click **Save layout** / **Save to account**.
3. **Trace overlay:** Inside **Edit layout**, click **Trace floor plan image** to drop a local PNG/JPG screenshot underneath the 2D grid (stays 100% in-browser, never uploaded), dial its opacity, and align walls, furniture, and smart device pins while watching the live isometric preview update.

Users can also click **Copy agent prompt** inside **Edit layout** to copy a ready-to-paste version of these instructions for any AI agent.

---

## 4. Evolution toward AR scanning & LLM room mapping

Layout JSON v2 is intentionally decoupled from any single capture method so `/smart-home` can ingest future capture pipelines without changing its renderer or Home Assistant controls:

- **iPhone RoomPlan (USDZ) / `/floor-planner`:** Project detected room wall polygons and furniture bounding boxes (`table`, `sofa`, `bed`, `storage`, `refrigerator`, `bathtub`, `sink`) onto the normalized `0..100` canvas and emit the exact same v2 JSON.
- **Multimodal LLM photo sweep:** Feed 3–6 wide-angle photos of each room plus the base floor plan to a vision model to refine furniture positions, orientation (`rotation`), and exact lamp / plug / speaker coordinates (`device_pins`).
- **Live rearranging:** Move furniture or drag smart lights between rooms in **Edit layout** to test room layouts and lighting setups before moving real hardware or updating Home Assistant areas.
