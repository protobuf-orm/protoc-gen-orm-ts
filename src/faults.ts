/**
 * What a failed call means, for whoever shows or handles an error and asks for
 * nothing: a form that says when to try again, say.
 *
 * `./query` has the same functions, and the whole engine with them. This has
 * them alone. It is not in the package's root because it reads Connect's errors,
 * and the root does without Connect.
 *
 * @module
 */

export { fateOf, retryAfter, unjudged } from './query/faults.js'
export type { Fate, Faults } from './query/faults.js'
