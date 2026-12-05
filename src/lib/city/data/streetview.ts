import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import type { ShotResult } from "./streetview.server";

const Input = z.object({
  reqs: z
    .array(z.object({ id: z.number().int(), lat: z.number(), lon: z.number(), tlat: z.number(), tlon: z.number() }))
    .min(1)
    .max(24),
});

export const fetchFacadeShotsFn = createServerFn({ method: "POST" })
  .validator((d) => Input.parse(d))
  .handler(async ({ data }): Promise<ShotResult> => {
    const { fetchFacadeShots } = await import("./streetview.server");
    return fetchFacadeShots(data.reqs);
  });
