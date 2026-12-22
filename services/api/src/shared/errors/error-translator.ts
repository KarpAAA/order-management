/**
 * Names an error of a technical layer that the filter of the API cannot know: the filter is
 * in `common/`, which imports no infrastructure. What it does not know it gives back.
 */
export interface ErrorTranslator {
  translate(err: unknown): unknown;
}

export const ERROR_TRANSLATOR = Symbol('ERROR_TRANSLATOR');
