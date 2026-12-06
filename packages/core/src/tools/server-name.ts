/**
 * The tool server's name, the same for every session (#3260 requirement 13). Its own
 * module, exported on its own subpath, so a development script run by plain Node can
 * read it without loading the rest of the core.
 */
export const UFFICI_TOOL_SERVER_NAME = "uffici";
