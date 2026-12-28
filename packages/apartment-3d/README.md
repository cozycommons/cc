# `@cozy/apartment-3d`

The three.js apartment renderer shared by Floor Planner and Smart Home: wall splitting and cutaways, furniture, lighting, camera rig, picking and the render loop. Plain ES modules with no Commons imports.

Consumers alias `@cozy/apartment-3d` to this directory in Vite and add `three` and `react` to `resolve.dedupe`, because the package has no `node_modules` of its own. Import modules by file, such as `@cozy/apartment-3d/runtime.js`.

`StudioControls.jsx` takes the app's own `Button` component as a prop.

Tests live in `projects/commons/web/src/apartment-3d/` and run with the Commons web suite.
