import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert";

// Import compiled module once; fetch is resolved dynamically at call time
const { MailClient } = await import("../dist/mail-client.js");

function createFetchMock() {
    const calls = [];
    const responses = [];

    const mock = async (url, options = {}) => {
        calls.push({ url, options });
        if (responses.length === 0) {
            throw new Error(`Unexpected fetch to ${url}`);
        }
        const response = responses.shift();
        if (response instanceof Response) {
            return response;
        }
        return {
            ok: true,
            status: 200,
            statusText: "OK",
            json: async () => response,
            text: async () => JSON.stringify(response),
        };
    };

    mock.enqueue = (response) => responses.push(response);
    mock.calls = () => calls;
    return mock;
}

// XSS vectors, each run through both HTML paths: explicit body_format "html"
// on the raw fragment, and auto-detection with the fragment wrapped in a full
// document. Nothing executable may survive; inert escaped text is tolerated.
const VECTORS = [
    { name: "script tag", html: "<p>hi</p><script>alert(1)</script>" },
    { name: "uppercase script tag", html: '<SCRIPT SRC="http://evil.example/x.js"></SCRIPT>' },
    { name: "split script tag", html: "<scr<script>ipt>alert(1)</scr</script>ipt>" },
    { name: "script with null byte", html: "<scri\u0000pt>alert(1)</scri\u0000pt>" },
    { name: "img onerror", html: '<img src=x onerror="alert(1)">' },
    { name: "img onload", html: '<img src=x onload="alert(1)">' },
    { name: "img javascript src", html: '<img src="javascript:alert(1)">' },
    { name: "img svg data URI", html: '<img src="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+">' },
    { name: "anchor javascript URI", html: '<a href="javascript:alert(1)">click</a>' },
    { name: "anchor mixed-case scheme", html: '<a href="JaVaScRiPt:alert(1)">click</a>' },
    { name: "anchor scheme with leading spaces", html: '<a href="   javascript:alert(1)">click</a>' },
    { name: "anchor scheme with tab entity", html: '<a href="jav&#x09;ascript:alert(1)">click</a>' },
    { name: "anchor scheme with newline entity", html: '<a href="jav&#x0A;ascript:alert(1)">click</a>' },
    { name: "anchor scheme with encoded first letter", html: '<a href="&#106;avascript:alert(1)">click</a>' },
    { name: "anchor vbscript URI", html: '<a href="vbscript:msgbox(1)">click</a>' },
    { name: "anchor data text/html URI", html: '<a href="data:text/html,<script>alert(1)</script>">click</a>' },
    { name: "anchor protocol-relative URI", html: '<a href="//evil.example/phish">click</a>' },
    { name: "anchor onclick with target", html: '<a href="https://example.com" target="_blank" onclick="steal()">click</a>' },
    { name: "iframe", html: '<iframe src="https://evil.example"></iframe>' },
    { name: "iframe srcdoc", html: '<iframe srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"></iframe>' },
    { name: "object with data URI", html: '<object data="data:text/html,<script>alert(1)</script>"></object>' },
    { name: "embed", html: '<embed src="https://evil.example/x.swf">' },
    { name: "form with input and button formaction", html: '<form action="javascript:alert(1)"><input name="pw"><button formaction="javascript:alert(2)">go</button></form>' },
    { name: "meta refresh javascript URI", html: '<meta http-equiv="refresh" content="0;url=javascript:alert(1)">' },
    { name: "meta refresh data URI", html: '<meta http-equiv="refresh" content="0;url=data:text/html,<script>alert(1)</script>">' },
    { name: "base tag", html: '<base href="javascript://">' },
    { name: "link stylesheet", html: '<link rel="stylesheet" href="http://evil.example/x.css">' },
    { name: "style block with import and url", html: '<style>@import "http://evil.example/y.css"; body{background:url("http://evil.example/x.gif")}</style>' },
    { name: "inline CSS url()", html: '<div style="background:url(https://tracker.example/p.gif)">x</div>' },
    { name: "inline CSS image-set()", html: '<div style="background-image:image-set(&quot;https://evil.example/x&quot; 1x)">x</div>' },
    { name: "inline CSS expression()", html: '<div style="width:expression(alert(1))">x</div>' },
    { name: "inline CSS behavior", html: '<div style="behavior:url(#default#time2)">x</div>' },
    { name: "inline CSS moz-binding", html: '<div style="-moz-binding:url(http://evil.example/x.xml#xss)">x</div>' },
    { name: "inline CSS position", html: '<div style="position:fixed;top:0;left:0">x</div>' },
    { name: "inline CSS escaped url()", html: '<div style="background-image:u\\72l(https://evil.example/x)">x</div>' },
    { name: "inline CSS comment obfuscation", html: '<div style="background:/*x*/url(https://evil.example/x)">x</div>' },
    { name: "noscript implied close (GHSA-x3q4-9hxx-gx8m)", html: '<noscript><p title="</noscript><img src=x onerror=alert(1)>">' },
    { name: "svg onload", html: '<svg onload=alert(1)><circle r="1"></circle></svg>' },
    { name: "SMIL animate javascript URI (GHSA-374f-7chj-9948)", html: '<svg><animate attributeName="href" values="javascript:alert(1)"/><a><text>x</text></a></svg>' },
    { name: "SMIL set onmouseover", html: '<svg><set attributeName="onmouseover" to="alert(1)"/></svg>' },
    { name: "math mXSS mutation", html: '<math><mtext><table><mglyph><style><!--</style><img src="--" onerror=alert(1)>' },
    { name: "video source onerror", html: '<video><source onerror="alert(1)"></video>' },
    { name: "body onload with style", html: '<body onload=alert(1) style="background:red">x</body>' },
    { name: "table javascript background", html: '<table background="javascript:alert(1)"><tr><td>x</td></tr></table>' },
    { name: "div onclick and class", html: '<div onclick="alert(1)" style="color:red" class="stealth">x</div>' },
];

// Raw markers that must never survive sanitization. Escaped inert text
// (&lt;script&gt;) is acceptable; these forms are not.
const FORBIDDEN_MARKERS = [
    "<script", "javascript:", "vbscript:", "srcdoc",
    "<iframe", "<object", "<embed", "<form", "<input", "<button", "<textarea", "<select",
    "<meta", "<base", "<link", "<style", "<svg", "<math", "<template", "<video", "<audio", "<source", "<noscript",
    "onerror", "onload", "onclick", "onfocus", "onmouseover", "onanimationstart",
    "url(", "image-set(", "expression(", "@import", "behavior:", "-moz-binding", "position:",
    "data:image/svg", "data:text/html", "class=",
];

describe("HTML security battery", () => {
    let fetchMock;
    let originalFetch;

    beforeEach(() => {
        fetchMock = createFetchMock();
        originalFetch = global.fetch;
        global.fetch = fetchMock;
    });

    afterEach(() => {
        global.fetch = originalFetch;
    });

    async function renderBody(html, bodyFormat) {
        const client = new MailClient("mock-token");

        fetchMock.enqueue({
            result: "success",
            data: [
                {
                    uuid: "mb-uuid",
                    hosting_id: 123,
                    mailbox: "test",
                    email: "test@test.com",
                },
            ],
        });
        await client.init();

        // identity lookup (fails here, falls back to the mailbox local part)
        fetchMock.enqueue(new Response("{}", { status: 403 }));

        fetchMock.enqueue({
            result: "success",
            data: { uuid: "draft-uuid", uid: "draft-uid" },
        });

        const args = [
            "to@test.com", "Security battery", html,
            undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        ];
        if (bodyFormat !== undefined) {
            args.push(bodyFormat);
        }
        await client.createDraft(...args);

        const calls = fetchMock.calls();
        return JSON.parse(calls[2].options.body).body;
    }

    function assertNeutralized(sent, vector) {
        for (const marker of FORBIDDEN_MARKERS) {
            assert.ok(!sent.includes(marker), `"${marker}" survived vector "${vector.name}": ${sent}`);
        }
    }

    it("keeps legitimate email HTML", async () => {
        const html = [
            '<table width="600"><tr><td style="padding:20px;color:#333">',
            '<h1>Title</h1><p>Text with <strong>bold</strong> and <em>italic</em>.</p>',
            '<a href="https://example.com" target="_blank">site</a>',
            '<a href="mailto:someone@example.com">mail</a>',
            '<img src="https://example.com/logo.png" alt="logo">',
            '<img src="cid:inline-image" alt="inline">',
            '<img src="data:image/png;base64,iVBORw0KGgo=" alt="pixel">',
            '<ul><li>one</li><li>two</li></ul>',
            "</td></tr></table>",
        ].join("");
        const sent = await renderBody(html, "html");

        assert.ok(sent.includes('<table width="600">'));
        assert.ok(sent.includes("<h1>Title</h1>"));
        assert.ok(sent.includes("<strong>bold</strong>"));
        assert.ok(sent.includes('<a href="https://example.com" target="_blank" rel="noopener noreferrer">site</a>'));
        assert.ok(sent.includes('<a href="mailto:someone@example.com">mail</a>'));
        assert.ok(sent.includes('<img src="https://example.com/logo.png" alt="logo" />'));
        assert.ok(sent.includes('<img src="cid:inline-image" alt="inline" />'));
        assert.ok(sent.includes('<img src="data:image/png;base64,iVBORw0KGgo=" alt="pixel" />'));
        assert.ok(sent.includes("<li>one</li>"));
    });

    it("explicit body_format text escapes a full HTML document", async () => {
        const sent = await renderBody('<!DOCTYPE html><html><body><h1>Title</h1><script>alert(1)</script></body></html>', "text");

        assert.ok(sent.includes("&lt;h1&gt;Title&lt;/h1&gt;"), "document should be escaped, not rendered");
        assert.ok(!sent.includes("<h1>"), "no raw markup may survive in text mode");
    });

    it("auto-detection leaves plain text alone", async () => {
        const sent = await renderBody("<p>looks like a tag</p> but is plain text");

        assert.ok(sent.includes("&lt;p&gt;looks like a tag&lt;/p&gt;"), "non-document bodies stay text");
        assert.ok(!sent.includes("<p>"));
    });

    for (const vector of VECTORS) {
        it(`neutralizes: ${vector.name} (body_format: html)`, async () => {
            const sent = await renderBody(vector.html, "html");
            assertNeutralized(sent, vector);
        });

        it(`neutralizes: ${vector.name} (auto-detect)`, async () => {
            const sent = await renderBody(`<!DOCTYPE html><html><body>${vector.html}</body></html>`);
            assertNeutralized(sent, vector);
        });
    }
});
