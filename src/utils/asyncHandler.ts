import type { NextFunction, Request, Response } from "express";

export type AsyncRouteHandler<TReq extends Request = Request> = (
  req: TReq,
  res: Response,
  next: NextFunction
) => Promise<void>;

export function asyncHandler<TReq extends Request = Request>(
  fn: AsyncRouteHandler<TReq>
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve(fn(req as TReq, res, next)).catch(next);
  };
}
