/**
 * Style manifest of the insights panel's chunk (`log2trace-insights.js`): the stylesheet modules whose CSS
 * the chunk carries and adopts when the panel is created.
 *
 * Like `src/styles.ts`, which lists the rest, nothing imports this file: the build
 * (`build/vanilla-extract.js`) bundles it into the chunk's `virtual:component-css`, and fails when a
 * `*.css.ts` file in this directory is not imported here. Shared stylesheets (the tokens) are not listed:
 * the element's manifest carries them, and the chunk only reads their names.
 */

import './panel.css.ts';
