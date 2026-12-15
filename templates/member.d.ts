/** Brief member entry for members.json */
export interface MemberEntry {
	name: string;
	title: string;
	roles: string[];
	active: boolean;
	/** `system`: a machine sender (e.g. a production monitor) that only the host writes as; never cycled. */
	type: 'human' | 'ai' | 'system';
	/** Optional notes — e.g. "talk to this person about X" */
	notes?: string;
	/** Optional email — used by the dashboard to map proxy/SSO identity headers to this member. */
	email?: string;
}

/** Root members.json structure */
export interface MembersManifest {
	members: MemberEntry[];
}
