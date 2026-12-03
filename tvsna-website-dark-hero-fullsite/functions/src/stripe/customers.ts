import type Stripe from "stripe";
import { stripe } from "./config.js";

/**
 * Whether a stored Stripe customer really is this member's. Every membership
 * customer is created by customerFor() in sessions.ts with metadata.uid, so a
 * customer naming another uid, or none, was never theirs to use — whatever
 * their Firestore record says. Without this check a record carrying someone
 * else's customer ID opened that person's billing portal.
 */
export async function customerBelongsTo(customerId: string, uid: string): Promise<boolean> {
  let customer: Stripe.Customer | Stripe.DeletedCustomer;
  try {
    customer = await stripe().customers.retrieve(customerId);
  } catch (error) {
    if ((error as { code?: string })?.code === "resource_missing") return false;
    throw error;
  }
  if ((customer as Stripe.DeletedCustomer).deleted) return false;
  return (customer as Stripe.Customer).metadata?.uid === uid;
}
