import { getMongoClient, getMongoDbName } from "./mongo-client.js";

/** CRM writes this document. The recorder only reads it. */
export const POLYMARKET_CREDENTIALS_COLLECTION = "polymarket_credentials";
export const POLYMARKET_CREDENTIALS_ID = "default";

export interface PolymarketCredentials {
  apiKey: string;
  secret: string;
  passphrase: string;
  chainlinkApiKey: string;
}

interface PolymarketCredentialsDocument {
  _id: string;
  apiKey?: string;
  secret?: string;
  passphrase?: string;
  chainlinkApiKey?: string;
  updatedAt?: Date | string;
}

function requiredString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * The single `polymarket_credentials` document (`_id: "default"`).
 * Null when the document is missing or any PolyBolt field is empty.
 * Does not create the collection or the document.
 */
export async function loadPolymarketCredentials(): Promise<PolymarketCredentials | null> {
  const mongo = await getMongoClient();
  const doc = await mongo
    .db(getMongoDbName())
    .collection<PolymarketCredentialsDocument>(POLYMARKET_CREDENTIALS_COLLECTION)
    .findOne({ _id: POLYMARKET_CREDENTIALS_ID });
  if (!doc) return null;
  const apiKey = requiredString(doc.apiKey);
  const secret = requiredString(doc.secret);
  const passphrase = requiredString(doc.passphrase);
  const chainlinkApiKey = requiredString(doc.chainlinkApiKey);
  if (!apiKey || !secret || !passphrase || !chainlinkApiKey) return null;
  return { apiKey, secret, passphrase, chainlinkApiKey };
}
