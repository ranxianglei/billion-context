interface ClaudeLaneIdentity {
    sessionId: string;
    customHeaders: string;
}

export function claudeLaneIdentity(): ClaudeLaneIdentity;
