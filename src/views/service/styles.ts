/**
 * Style manifest of the service view's chunk (`log2trace-view-service.js`): the stylesheet modules whose CSS the
 * chunk carries and adopts when the view mounts.
 *
 * Like `src/styles.ts`, which lists the rest, nothing imports this file: the build
 * (`build/vanilla-extract.js`) bundles it into the chunk's `virtual:component-css`, and fails when a
 * `*.css.ts` file in this directory is not imported here. Shared stylesheets (the tokens, the a11y
 * helpers) are not listed: the element's manifest carries them, and the chunk only reads their names.
 */

import './view.css.ts';
