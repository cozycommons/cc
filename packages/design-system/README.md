# Cozy Design

Use [Cozy Design](commons/tokens.css) for shared interfaces. Import
[the theme](../../projects/commons/web/src/design/commons-theme.css) and apply
`.commons-theme` to the page. It follows the system appearance unless
`data-theme="light"` or `data-theme="dark"` is set on the same element.

Use the [shared controls](../../projects/commons/web/src/components/ui/) in React.
[Component styles](commons/components.css), [spacing](commons/spacing.css) and
[data patterns](commons/data-patterns.css) support existing CSS consumers.
Geist Variable ships with its [license](commons/geist-LICENSE.txt).

Extend Cozy Design instead of adding a parallel variant. Start with existing
semantic roles and components; promote reusable additions to the shared package
and show them in the [Cozy Design gallery](/design). Light and dark are
appearances of the same system. Existing product identities, including the
separate [Dice gallery](/design/dice), stay scoped to their products.
