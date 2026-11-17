"""Recover supported SQL table operations without executing statements or reading literal values."""
import re


def sql_references(sql):
    """Keep query-block aliases and write targets separate from read-only source tables."""
    tokens = []
    pattern = r"\s+|--[^\r\n]*|/\*[\s\S]*?\*/|'(?:''|[^'])*'|\$(?P<tag>[a-zA-Z_]\w*)?\$[\s\S]*?\$(?P=tag)\$|\$\$[\s\S]*?\$\$|\"(?:\"\"|[^\"])*\"|`(?:``|[^`])*`|\[(?:\]\]|[^\]])*\]|[^\W\d][\w$]*|."
    for match in re.finditer(pattern, sql, re.UNICODE):
        text = match.group()
        if text.isspace() or text.startswith(('--', '/*')):
            continue
        if text.startswith(("'", '$')):
            tokens.append(('', 'value'))
        elif text[0] in ('"', '`', '['):
            tokens.append((text[1:-1].replace('""', '"').replace('``', '`').replace(']]', ']'), 'identifier'))
        else:
            tokens.append((text, 'word' if re.match(r'[^\W\d]', text) else 'punctuation'))
    references = {}
    reserved = set('SELECT SET WHERE VALUES RETURNING ON AS FROM JOIN GROUP ORDER HAVING LIMIT UNION EXCEPT INTERSECT DO INTO UPDATE DELETE INSERT'.split())

    def keyword(index):
        """Only unquoted words identify clauses."""
        return tokens[index][0].upper() if index < len(tokens) and tokens[index][1] == 'word' else ''

    def token(index):
        """Lookahead may reach the end of a well-formed query block."""
        return tokens[index][0] if index < len(tokens) else ''

    def close(start, end):
        """Balanced groups isolate subqueries from function arguments and column lists."""
        depth = 0
        for index in range(start, end):
            if token(index) == '(':
                depth += 1
            elif token(index) == ')':
                depth -= 1
                if not depth:
                    return index
        return end

    def name(index, end):
        """Parse qualified table names without treating clause keywords as identifiers."""
        parts = []
        while index < end:
            value, kind = tokens[index]
            if kind not in ('word', 'identifier') or (kind == 'word' and keyword(index) in reserved):
                return None
            parts.append(value)
            index += 1
            if token(index) != '.':
                break
            index += 1
        return ('.'.join(parts), index) if parts else None

    def scan(start, end, inherited=frozenset()):
        """CTE identifiers shadow tables only inside their containing statement."""
        aliases = set(inherited)
        main = start
        if keyword(main) == 'WITH':
            main += 1
            if keyword(main) == 'RECURSIVE':
                main += 1
            bodies = []
            while main < end:
                alias = name(main, end)
                if not alias:
                    return
                aliases.add(alias[0].lower())
                main = alias[1]
                if token(main) == '(':
                    main = close(main, end) + 1
                if keyword(main) != 'AS':
                    return
                main += 1
                if keyword(main) == 'NOT':
                    main += 1
                if keyword(main) == 'MATERIALIZED':
                    main += 1
                if token(main) != '(':
                    return
                finish = close(main, end)
                bodies.append((main + 1, finish))
                main = finish + 1
                if token(main) != ',':
                    break
                main += 1
            for begin, finish in bodies:
                scan(begin, finish, aliases)
        statement = keyword(main)
        if statement not in ('SELECT', 'INSERT', 'REPLACE', 'UPDATE', 'DELETE'):
            index = main
            while index < end:
                if token(index) == '(':
                    finish = close(index, end)
                    scan(index + 1, finish, aliases)
                    index = finish
                index += 1
            return
        in_from = False
        index = main
        while index < end:
            word = keyword(index)
            if token(index) == '(':
                finish = close(index, end)
                scan(index + 1, finish, aliases)
                index = finish + 1
                continue
            if word in ('WHERE', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'RETURNING', 'UNION', 'EXCEPT', 'INTERSECT', 'ON'):
                in_from = False
            operation = None
            target = index + 1
            if index == main and statement == 'UPDATE':
                operation = 'write'
                if keyword(target) == 'OR':
                    target += 2
            elif word == 'INTO' and statement in ('INSERT', 'REPLACE'):
                operation = 'write'
            elif word in ('FROM', 'JOIN') or (word == 'USING' and statement == 'DELETE'):
                operation = 'write' if word == 'FROM' and statement == 'DELETE' and index == main + 1 else 'read'
                in_from = True
            elif token(index) == ',' and in_from:
                operation = 'read'
            if operation:
                table = name(target, end)
                if table and not (token(table[1]) == '(' and operation == 'read') and table[0].lower() not in aliases:
                    references[(operation, table[0])] = (table[0], operation)
            index += 1
    start = depth = 0
    for index in range(len(tokens) + 1):
        if token(index) == '(':
            depth += 1
        elif token(index) == ')':
            depth -= 1
        if index == len(tokens) or (token(index) == ';' and not depth):
            scan(start, index)
            start = index + 1
    return list(references.values())
