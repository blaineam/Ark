"""GitHub Actions expressions: enough of the documented language to decide what a workflow would run.
https://docs.github.com/actions/reference/workflows-and-actions/expressions
Unknown functions raise instead of guessing."""
import json, math, re

TOK = re.compile(r"""\s*(?:(?P<num>-?0x[0-9a-fA-F]+|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|(?P<str>'(?:[^']|'')*')|(?P<op>&&|\|\||==|!=|<=|>=|[!<>()\[\],.*])|(?P<id>[A-Za-z_][\w-]*))""")


class ExprError(Exception):
    pass


def tokenize(s):
    out, i = [], 0
    s = s.strip()
    while i < len(s):
        m = TOK.match(s, i)
        if not m or m.end() == i:
            raise ExprError(f"cannot read expression at {s[i:i+30]!r} in {s!r}")
        out.append((m.lastgroup, m.group(m.lastgroup)))
        i = m.end()
        while i < len(s) and s[i].isspace():
            i += 1
    return out


def truthy(v):
    return not (v is None or v is False or v == "" or (isinstance(v, (int, float)) and not isinstance(v, bool) and (v == 0 or v != v)))


def to_num(v):
    if v is None: return 0
    if isinstance(v, bool): return int(v)
    if isinstance(v, (int, float)): return v
    if isinstance(v, str):
        t = v.strip()
        if not t: return 0
        try: return int(t, 16) if t.lower().startswith("0x") else float(t)
        except ValueError: return math.nan
    return math.nan


def to_str(v):
    if v is None: return ""
    if v is True: return "true"
    if v is False: return "false"
    if isinstance(v, float) and v.is_integer(): return str(int(v))
    if isinstance(v, (dict, list)): return "Object" if isinstance(v, dict) else "Array"
    return str(v)


def eq(a, b):
    if isinstance(a, str) and isinstance(b, str): return a.lower() == b.lower()
    if isinstance(a, (dict, list)) or isinstance(b, (dict, list)): return a is b
    if type(a) is type(b): return a == b
    return to_num(a) == to_num(b)


def less(a, b):
    if isinstance(a, str) and isinstance(b, str): return a.lower() < b.lower()
    return to_num(a) < to_num(b)


def look(obj, key):
    if isinstance(obj, Star):
        return Star([r for r in (look(o, key) for o in obj) if r is not None])
    if isinstance(obj, list):
        n = to_num(key)
        return obj[int(n)] if n == n and 0 <= n < len(obj) else None
    if isinstance(obj, dict):
        k = to_str(key)
        if k in obj: return obj[k]
        if hasattr(obj, "missing"): return obj.missing(k)
        for x in obj:
            if x.lower() == k.lower(): return obj[x]
    return None


class Star(list):
    pass


class Parser:
    def __init__(self, text, ctx, status):
        self.t, self.i, self.ctx, self.status, self.used_status, self.text = tokenize(text), 0, ctx, status, False, text

    def peek(self): return self.t[self.i] if self.i < len(self.t) else (None, None)
    def take(self, val=None):
        k, v = self.peek()
        if val is not None and v != val: raise ExprError(f"expected {val!r}, got {v!r} in {self.text!r}")
        self.i += 1
        return k, v

    def run(self):
        v = self.or_()
        if self.i != len(self.t): raise ExprError(f"leftover {self.t[self.i:]} in {self.text!r}")
        return v

    # && and || return an operand, as GitHub does. Both sides are parsed (and evaluated: nothing here has side effects).
    def or_(self):
        v = self.and_()
        while self.peek()[1] == "||" and self.peek()[0] == "op":
            self.take(); r = self.and_(); v = v if truthy(v) else r
        return v

    def and_(self):
        v = self.cmp()
        while self.peek() == ("op", "&&"):
            self.take(); r = self.cmp(); v = r if truthy(v) else v
        return v

    def cmp(self):
        v = self.unary()
        while self.peek()[0] == "op" and self.peek()[1] in ("==", "!=", "<", "<=", ">", ">="):
            o = self.take()[1]; r = self.unary()
            v = {"==": lambda: eq(v, r), "!=": lambda: not eq(v, r), "<": lambda: less(v, r), ">": lambda: less(r, v),
                 "<=": lambda: less(v, r) or eq(v, r), ">=": lambda: less(r, v) or eq(v, r)}[o]()
        return v

    def unary(self):
        if self.peek() == ("op", "!"):
            self.take(); return not truthy(self.unary())
        return self.post(self.atom())

    def post(self, v):
        while True:
            k, o = self.peek()
            if (k, o) == ("op", "."):
                self.take(); k2, name = self.take()
                v = Star(v.values() if isinstance(v, dict) else v or []) if name == "*" else look(v, name)
            elif (k, o) == ("op", "["):
                self.take()
                if self.peek() == ("op", "*"):
                    self.take(); v = Star(v.values() if isinstance(v, dict) else v or [])
                else:
                    v = look(v, self.or_())
                self.take("]")
            else:
                return v

    def atom(self):
        k, v = self.take()
        if k == "num": return int(v, 16) if "x" in v.lower() else (float(v) if re.search(r"[.eE]", v) else int(v))
        if k == "str": return v[1:-1].replace("''", "'")
        if (k, v) == ("op", "("):
            r = self.or_(); self.take(")"); return r
        if k == "id":
            if self.peek() == ("op", "("):
                self.take(); args = []
                while self.peek() != ("op", ")"):
                    args.append(self.or_())
                    if self.peek() == ("op", ","): self.take()
                self.take(")")
                return self.call(v.lower(), args)
            if v.lower() in ("true", "false", "null"): return {"true": True, "false": False, "null": None}[v.lower()]
            if v not in self.ctx: raise ExprError(f"unknown context {v!r} in {self.text!r}")
            return self.ctx[v]
        raise ExprError(f"unexpected {v!r} in {self.text!r}")

    def call(self, f, a):
        if f in ("success", "always", "failure", "cancelled"):
            self.used_status = True
            return {"always": True, "cancelled": False, "success": self.status == "success", "failure": self.status == "failure"}[f]
        if f == "contains":
            if isinstance(a[0], list): return any(eq(x, a[1]) for x in a[0])
            return to_str(a[1]).lower() in to_str(a[0]).lower()
        if f == "startswith": return to_str(a[0]).lower().startswith(to_str(a[1]).lower())
        if f == "endswith": return to_str(a[0]).lower().endswith(to_str(a[1]).lower())
        if f == "format":
            s = to_str(a[0]).replace("{{", "\0").replace("}}", "\1")
            for i, x in enumerate(a[1:]): s = s.replace("{%d}" % i, to_str(x))
            return s.replace("\0", "{").replace("\1", "}")
        if f == "join": return (to_str(a[1]) if len(a) > 1 else ",").join(to_str(x) for x in (a[0] or []))
        if f == "tojson": return json.dumps(a[0])
        if f == "fromjson": return json.loads(to_str(a[0]) or "null")
        if f == "hashfiles": return "0" * 64
        raise ExprError(f"unknown function {f}() in {self.text!r}")


WHOLE = re.compile(r"^\s*\$\{\{((?:(?!\}\}).)*)\}\}\s*$", re.S)
PART = re.compile(r"\$\{\{((?:'(?:[^']|'')*'|(?!\}\}).)*)\}\}", re.S)


def evaluate(text, ctx, status="success"):
    p = Parser(text, ctx, status)
    return p.run(), p.used_status


def fill(value, ctx, status="success"):
    """Fill ${{ }} in a string, list or mapping."""
    if isinstance(value, dict): return {k: fill(v, ctx, status) for k, v in value.items()}
    if isinstance(value, list): return [fill(v, ctx, status) for v in value]
    if not isinstance(value, str): return value
    m = WHOLE.match(value)
    if m: return evaluate(m.group(1), ctx, status)[0]
    return PART.sub(lambda m: to_str(evaluate(m.group(1), ctx, status)[0]), value)


def condition(cond, ctx, status):
    """An `if:`. Without a status function GitHub means success() && (...)."""
    if cond is None: return status == "success"
    if isinstance(cond, bool): return cond and status == "success"
    s = str(cond)
    m = WHOLE.match(s)
    if m: s = m.group(1)
    elif "${{" in s: s = "'" + PART.sub(lambda x: to_str(evaluate(x.group(1), ctx, status)[0]), s).replace("'", "''") + "'"
    v, used = evaluate(s, ctx, status)
    return truthy(v) and (used or status == "success")
