import { Errors } from '../utils/errors.js';

/**
 * Zod validation middleware for body, query, and params.
 */
export function validate({ body, query, params }) {
  return (req, res, next) => {
    try {
      if (params) {
        const result = params.safeParse(req.params);
        if (!result.success) {
          return next(
            Errors.validation('Invalid URL parameters', formatZodIssues(result.error.issues))
          );
        }
        req.params = result.data;
      }
      if (query) {
        const result = query.safeParse(req.query);
        if (!result.success) {
          return next(
            Errors.validation('Invalid query parameters', formatZodIssues(result.error.issues))
          );
        }
        req.query = result.data;
      }
      if (body) {
        const result = body.safeParse(req.body);
        if (!result.success) {
          return next(
            Errors.validation('Invalid request body', formatZodIssues(result.error.issues))
          );
        }
        req.body = result.data;
      }
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

function formatZodIssues(issues) {
  return issues.map((issue) => ({
    field: issue.path.join('.') || 'root',
    message: issue.message,
  }));
}
