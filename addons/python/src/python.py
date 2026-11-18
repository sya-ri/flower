"""Extract Python syntax and symbol evidence without importing analyzed application code."""
import argparse
import ast
import builtins
import importlib.util
import json
import logging
import re
import sys
from collections import Counter, defaultdict
from functools import cache
from pathlib import Path
from types import SimpleNamespace

try:
    import tomllib
except ModuleNotFoundError:
    tomllib = None


# Public standard-library constructors and factories with a documented return interface.
STANDARD_FACTORIES = {
    'argparse.ArgumentParser': argparse.ArgumentParser,
    'logging.getLogger': logging.Logger,
    'logging.Logger': logging.Logger,
    'pathlib.Path': Path,
    're.compile': re.Pattern,
}

# The default JSON decoder returns only Python data, without a custom class or object hook.
JSON_VALUE_TYPES = (dict, list, str, int, float, bool, type(None))

# Methods with a stable return type on a proven standard receiver.
STANDARD_RETURNS = {
    dict: { 'copy': dict },
    list: { 'copy': list },
    set: { 'copy': set },
    str: {
        **dict.fromkeys(('capitalize', 'casefold', 'center', 'format', 'join', 'lower',
                         'lstrip', 'removeprefix', 'removesuffix', 'replace', 'rstrip',
                         'strip', 'swapcase', 'title', 'upper'), str),
        **dict.fromkeys(('rsplit', 'split', 'splitlines'), list),
        'encode': bytes,
    },
    bytes: {
        **dict.fromkeys(('join', 'lower', 'lstrip', 'removeprefix', 'removesuffix',
                         'replace', 'rstrip', 'strip', 'upper'), bytes),
        **dict.fromkeys(('rsplit', 'split', 'splitlines'), list),
        'decode': str,
    },
    Path: {
        **dict.fromkeys(('absolute', 'expanduser', 'joinpath', 'relative_to', 'resolve',
                         'with_name', 'with_stem', 'with_suffix'), Path),
        'read_text': str,
        'read_bytes': bytes,
    },
}


def declared_dependencies(manifests, diagnostics):
    """Read declared distribution names without installing packages or importing target code."""
    dependencies = {}
    local_packages = set()
    if tomllib is None:
        return dependencies, local_packages
    for manifest in manifests:
        if 'contents' not in manifest:
            continue
        try:
            data = tomllib.loads(manifest['contents'])
        except tomllib.TOMLDecodeError:
            diagnostics.append({'code': 'PYTHON_MANIFEST', 'message': 'Invalid pyproject.toml', 'file': manifest['file']})
            continue
        project = data.get('project')
        if not isinstance(project, dict):
            continue
        name = project.get('name')
        if isinstance(name, str):
            local_packages.add(re.sub(r'[-_.]+', '-', name.lower()))
        options = project.get('optional-dependencies')
        groups = [project.get('dependencies'), *(options.values() if isinstance(options, dict) else [])]
        declared = set()
        for group in groups:
            if not isinstance(group, list):
                continue
            for requirement in group:
                match = re.match(r'^\s*([a-zA-Z_][\w.-]*)\s*(?:\[[^\]]*\]\s*)?(.*)$', requirement) if isinstance(requirement, str) else None
                if match and not match[2].startswith('@'):
                    declared.add(re.sub(r'[-_.]+', '-', match[1].lower()))
        tool = data.get('tool')
        uv = tool.get('uv') if isinstance(tool, dict) else None
        uv_sources = uv.get('sources') if isinstance(uv, dict) else None
        if isinstance(uv_sources, dict):
            for name, source in uv_sources.items():
                candidates = source if isinstance(source, list) else [source]
                if any(isinstance(item, dict) and (item.get('workspace') or 'path' in item) for item in candidates):
                    declared.discard(re.sub(r'[-_.]+', '-', name.lower()))
        dependencies[manifest['projectId']] = declared
    return dependencies, local_packages


def reference_root(node):
    """Separate an explicit dotted reference from a computed receiver."""
    parts = []
    while isinstance(node, ast.Attribute):
        parts.append(node.attr)
        node = node.value
    return (node.id, list(reversed(parts))) if isinstance(node, ast.Name) else (None, [])


def lexical_bindings(node):
    """Recognize names that may shadow a module import or a builtin."""
    if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
        return node.id
    if isinstance(node, ast.arg):
        return node.arg
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.ExceptHandler, ast.MatchAs, ast.MatchStar)):
        return node.name
    if isinstance(node, ast.MatchMapping):
        return node.rest
    return None


def analyze(context):
    """Coordinate optional Python rule modules around one language-only AST and symbol index."""
    result = {key: [] for key in ('nodes', 'edges', 'requests', 'diagnostics', 'unresolved', 'callBoundaries', 'analyzedFiles')}
    nodes, functions, names, imports, assignments = ({}, {}, {}, {}, {})
    modules, trees, files = ({}, {}, {item['path']: item for item in context['files']})
    projects = {item['id']: item for item in context['projects']}
    bindings, classes, defaults = ({}, {}, set())
    annotations, declarations = {}, {}
    parents = {}
    lines_by_path = {path: source['text'].splitlines() for path, source in files.items()}
    declared, workspace_packages = declared_dependencies(context.get('manifests', []), result['diagnostics'])
    top_imports, all_imports, relative_imports, bound, mutated = ({}, {}, {}, {}, {})
    wildcard_files = set()

    def invocation(path, node):
        """Preserve immediate result handling and lexical branch evidence without promise assumptions."""
        parent = parents.get(id(node))
        completion = 'awaited' if isinstance(parent, ast.Await) else 'returned' if isinstance(parent, (ast.Return, ast.Lambda)) else 'discarded' if isinstance(parent, ast.Expr) else 'captured'
        conditions = []
        child = node
        while parent is not None and not isinstance(parent, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            branch = None
            if isinstance(parent, (ast.If, ast.IfExp)) and child is not parent.test:
                branch = 'then' if (child in parent.body if isinstance(parent, ast.If) else child is parent.body) else 'else'
            elif isinstance(parent, (ast.For, ast.AsyncFor, ast.While)) and child in parent.body:
                branch = 'loop'
            elif isinstance(parent, ast.BoolOp) and child is not parent.values[0]:
                branch = 'short-circuit-and' if isinstance(parent.op, ast.And) else 'short-circuit-or'
            elif isinstance(parent, ast.ExceptHandler):
                branch = 'catch'
            if branch:
                conditions.append({**span(path, parent), 'branch': branch})
            child, parent = parent, parents.get(id(parent))
        return {'completion': completion, 'conditions': list(reversed(conditions))}

    def span(path, node):
        """Convert Python UTF-8 AST positions to portable one-based UTF-16 source ranges."""
        line = getattr(node, 'lineno', 1)
        end_line = getattr(node, 'end_lineno', line)
        lines = lines_by_path[path]

        def column(number, offset):
            """Translate a byte offset on one source line to an exclusive or inclusive UTF-16 column."""
            text = lines[number - 1] if 0 < number <= len(lines) else ''
            prefix = text.encode('utf-8')[:offset].decode('utf-8', errors='ignore')
            return len(prefix.encode('utf-16-le')) // 2 + 1
        return {'file': path, 'line': line, 'column': column(line, getattr(node, 'col_offset', 0)), 'endLine': end_line, 'endColumn': column(end_line, getattr(node, 'end_col_offset', 0))}

    def add_node(path, node, kind, label, **overrides):
        """Register a source-owned definition once and return its portable graph identity."""
        source, location = (files[path], span(path, node))
        project = projects[source['projectId']]
        identity = overrides.pop('id', f"{kind}:{path}:{location['line']}:{label}#{getattr(node, 'col_offset', 0) + 1}")
        if identity not in nodes:
            item = {'id': identity, 'kind': kind, 'label': label, 'language': 'python', 'projectId': source['projectId'], 'serviceId': source['serviceId'], 'runtime': project.get('runtime', 'python'), 'layer': project.get('layer', 'unknown'), **location, **overrides}
            if item['runtime'] == 'unknown':
                item['runtime'] = 'python'
            nodes[identity] = item
            result['nodes'].append(item)
        return nodes[identity]

    def edge(source, target, path, node, kind='call', evidence='python-symbol', confidence='resolved'):
        """Retain the source occurrence and confidence for a dependency between two nodes."""
        line = getattr(node, 'lineno', 1)
        item = {'from': source['id'], 'to': target['id'], 'kind': kind, 'confidence': confidence, 'evidence': evidence, **span(path, node)}
        if isinstance(node, ast.Call):
            item['invocation'] = invocation(path, node)
        if evidence == 'python-symbol':
            item['executes'] = True
        item['id'] = f"{item['from']}>{item['to']}:{path}:{line}:{item['column']}:{kind}"
        result['edges'].append(item)

    def module_name(path):
        """Derive an import identity relative to the owning source project."""
        root = projects[files[path]['projectId']]['root']
        local = path if root == '.' else path[len(root) + 1:]
        if local.startswith('src/'):
            local = local[4:]
        return re.sub('(?:/__init__)?\\.py$', '', local).replace('/', '.')

    exports = {}

    def exported(name):
        """Follow explicit re-exports between captured modules without importing them."""
        if name not in exports:
            return name
        seen = set()
        while name in exports and name not in seen and name not in bindings and name not in classes and name not in names:
            seen.add(name)
            name = exports[name]
        return name

    def qualified(path, node):
        """Resolve source imports and package re-exports to their declaring module."""
        if isinstance(node, ast.Name):
            local = scoped_import(path, node, node.id)
            if local:
                return exported(local[0])
            return exported(imports[path].get(node.id, f'{modules[path]}.{node.id}'))
        if isinstance(node, ast.Attribute):
            base = qualified(path, node.value)
            return exported(f'{base}.{node.attr}') if base else None
        return None

    def value(path, node, seen=None):
        """Recover supported static values without evaluating project code or recursive assignments."""
        if node is None:
            return None
        seen = set() if seen is None else seen
        if id(node) in seen:
            return None
        seen = seen | {id(node)}
        if isinstance(node, ast.Constant) and isinstance(node.value, (str, int, float)):
            return str(node.value)
        if isinstance(node, ast.JoinedStr):
            return ''.join((str(item.value) if isinstance(item, ast.Constant) else value(path, item.value, seen) or '{param}' for item in node.values))
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
            left, right = (value(path, node.left, seen), value(path, node.right, seen))
            return None if left is None and right is None else (left or '{param}') + (right or '{param}')
        if isinstance(node, ast.Name):
            binding = bindings.get(qualified(path, node))
            if binding:
                return value(binding[0], binding[1], seen)
            return value(path, assignments[path].get(node.id), seen)
        if isinstance(node, ast.Attribute):
            binding = bindings.get(qualified(path, node.value))
            if binding and isinstance(binding[1], ast.Call):
                constructor_path, constructor = binding
                definition = classes.get(qualified(constructor_path, constructor.func))
                if definition:
                    class_path, declaration = definition
                    for field in declaration.body:
                        if isinstance(field, ast.AnnAssign) and isinstance(field.target, ast.Name) and (field.target.id == node.attr) and (field.value is not None):
                            identity = (class_path, field.lineno)
                            if identity not in defaults:
                                defaults.add(identity)
                                result['diagnostics'].append({'code': 'CONFIG_DEFAULT', 'message': f'Using declared default for {node.attr}; runtime configuration can override it', 'file': class_path, 'line': field.lineno})
                            override = next((item.value for item in constructor.keywords if item.arg == node.attr), None)
                            return value(constructor_path, override, seen) if override is not None else value(class_path, field.value, seen)
        return None

    def symbol(path, node, owner=None):
        """Find a known implementation, including methods reached through self or cls."""
        if isinstance(node, ast.Name) and owner:
            scope = owner['label'].split('.')
            while scope:
                parent = f'{modules[path]}.{".".join(scope)}'
                target = names.get(f'{parent}.{node.id}') if parent in names else None
                if target:
                    return target
                scope.pop()
        if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and (node.value.id in ('self', 'cls')) and owner:
            parent = owner['label'].rsplit('.', 1)[0]
            return names.get(f'{modules[path]}.{parent}.{node.attr}')
        return names.get(qualified(path, node))

    def stable_reference(path, node, allow_local=False):
        """Accept explicit imports or uniquely bound module names without captured shadows."""
        root, suffix = reference_root(node)
        if not root or path in wildcard_files or root in mutated[path]:
            return None
        local = scoped_import(path, node, root)
        if local:
            imported, relative = local
            if not relative or allow_local:
                reference = '.'.join([imported, *suffix])
                return exported(reference) if allow_local else reference
            return None
        imported = top_imports[path].get(root)
        if imported and not bound[path][root] and all_imports[path].get(root) == {imported}:
            if allow_local or root not in relative_imports[path]:
                reference = '.'.join([imported, *suffix])
                return exported(reference) if allow_local else reference
        if allow_local and not suffix and bound[path][root] == 1 and root not in all_imports[path]:
            return f'{modules[path]}.{root}'
        return None

    @cache
    def typing_imports(path):
        """Read explicit imports under the standard type-checking guard without executing the file."""
        imports_for_types = {}
        for statement in trees[path].body:
            if isinstance(statement, ast.If) and stable_reference(path, statement.test) in ('typing.TYPE_CHECKING', 'typing_extensions.TYPE_CHECKING'):
                for item in statement.body:
                    imports_for_types.update(import_aliases(path, item))
        return imports_for_types

    def annotation_reference(path, node):
        """Allow type-only imports for annotations while preserving runtime binding rules elsewhere."""
        direct = stable_reference(path, node, allow_local=True)
        if direct:
            return direct
        root, suffix = reference_root(node)
        if not root or path in wildcard_files or bound[path][root] or root in mutated[path]:
            return None
        imported = typing_imports(path).get(root)
        if imported and all_imports[path].get(root) == {imported}:
            return exported('.'.join([imported, *suffix]))
        return None

    def source_class(path, node):
        """Resolve a captured class through explicit imports and single source aliases."""
        name = stable_reference(path, node, allow_local=True)
        seen = set()
        while name and name not in classes and name in bindings and name not in seen:
            seen.add(name)
            owner_path, value_node = bindings[name]
            alias = name.rsplit('.', 1)[-1]
            if owner_path in wildcard_files or bound[owner_path][alias] != 1 or alias in all_imports[owner_path] or alias in mutated[owner_path]:
                return None
            name = stable_reference(owner_path, value_node, allow_local=True)
        if name in classes:
            owner_path, declaration = classes[name]
            identifier = declaration.name
            if owner_path not in wildcard_files and bound[owner_path][identifier] == 1 and identifier not in all_imports[owner_path] and identifier not in mutated[owner_path]:
                return name, owner_path, declaration
        return None

    @cache
    def class_member(identity, member, inherited_only=False, seen=frozenset()):
        """Follow a single captured base chain while rejecting ambiguous or overwritten members."""
        if identity in seen or identity not in classes:
            return None
        path, declaration = classes[identity]
        if not inherited_only:
            definitions = [item for item in declaration.body if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) and item.name == member]
            if len(definitions) > 1 or member in member_writes(identity):
                return None
            if definitions:
                method = definitions[0]
                if any(isinstance(item, ast.Name) and item.id == 'property' for item in method.decorator_list):
                    return None
                return functions[id(method)]
        if len(declaration.bases) == 1 and not declaration.keywords:
            base = source_class(path, declaration.bases[0])
            if base:
                return class_member(base[0], member, False, seen | {identity})
        return None

    @cache
    def member_writes(identity):
        """Reject instance or class attribute writes that can replace the selected method."""
        _, declaration = classes[identity]
        members = set()
        for item in declaration.body:
            if isinstance(item, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
                targets = item.targets if isinstance(item, ast.Assign) else [item.target]
                members.update(target.id for target in targets if isinstance(target, ast.Name))
            if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                for node in ast.walk(item):
                    if isinstance(node, ast.Attribute) and isinstance(node.ctx, (ast.Store, ast.Del)):
                        members.add(node.attr)
        return members

    def instance_reference(identity):
        """Recover a single statically initialized module variable."""
        if identity not in bindings:
            return None
        owner, value_node = bindings[identity]
        name = identity.rsplit('.', 1)[-1]
        if owner in wildcard_files or bound[owner][name] != 1 or name in mutated[owner] or name in all_imports[owner]:
            return None
        return identity, owner, value_node

    def external_package(path, imported):
        """Require a declared dependency in the project that introduces the imported value."""
        if not imported or '.' not in imported:
            return None
        package, _, exported_name = imported.partition('.')
        distribution = re.sub(r'[-_.]+', '-', package.lower())
        project_id = files[path]['projectId']
        if package in captured_roots or distribution in workspace_packages or distribution not in declared.get(project_id, ()):
            return None
        return package, exported_name, distribution

    @cache
    def variable_scope(node):
        """Locate the enclosing scope of a declaration or write."""
        parent = parents.get(id(node))
        if parent is None or isinstance(parent, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            return parent
        return variable_scope(parent)

    @cache
    def library_instance(identity):
        """Keep a typed module receiver when every captured global assignment uses the same factory."""
        if identity not in annotations:
            return None
        path, initial = bindings[identity]
        name = identity.rsplit('.', 1)[-1]
        annotation = stable_reference(path, annotations[identity])
        factory = stable_reference(path, initial.func) if isinstance(initial, ast.Call) else None
        if not annotation or not factory or annotation.split('.', 1)[0] != factory.split('.', 1)[0]:
            return None
        if path in wildcard_files or name in all_imports[path] or not external_package(path, annotation):
            return None
        module = trees[path]
        tree_nodes = list(ast.walk(module))
        globals_in = {variable_scope(node) for node in tree_nodes if isinstance(node, ast.Global) and name in node.names}
        globals_in.add(module)
        local_scopes = {variable_scope(node) for node in tree_nodes if lexical_bindings(node) == name} - globals_in
        replaced_members = set()
        for node in tree_nodes:
            if isinstance(node, ast.Attribute) and isinstance(node.ctx, (ast.Store, ast.Del)) and isinstance(node.value, ast.Name) and node.value.id == name:
                if variable_scope(node) not in local_scopes:
                    replaced_members.add(node.attr)
            if lexical_bindings(node) != name or variable_scope(node) not in globals_in:
                continue
            assignment = parents.get(id(node))
            if not isinstance(assignment, (ast.Assign, ast.AnnAssign)) or not isinstance(assignment.value, ast.Call):
                return None
            if stable_reference(path, assignment.value.func) != factory:
                return None
        return path, annotation, replaced_members

    def standard_call(path, node, imported):
        """Classify interpreter builtins and explicit standard-library namespaces."""
        if unshadowed_builtin(path, node) and node.id not in {'eval', 'exec', '__import__'}:
            return f'Python builtin {node.id} has no captured lexical shadow.'
        if isinstance(node, ast.Attribute):
            native = native_type(path, node.value)
            if native is not None and callable(getattr(native, node.attr, None)):
                return f'The receiver expression constructs a Python {native.__name__}.'
        if imported and '.' in imported:
            root = imported.split('.', 1)[0]
            if root in sys.stdlib_module_names and root not in captured_roots:
                return f'Explicit import {imported} belongs to the interpreter standard library.'
        return None

    def unshadowed_builtin(path, node):
        """Check the ownership of an interpreter builtin independently of its behavior."""
        return (isinstance(node, ast.Name) and path not in wildcard_files and node.id not in all_imports[path]
                and not bound[path][node.id] and callable(getattr(builtins, node.id, None)))

    def native_type(path, node):
        """Recognize exact native values constructed by syntax or a builtin type."""
        for kinds, native in (((ast.List, ast.ListComp), list), ((ast.Dict, ast.DictComp), dict),
                              ((ast.Set, ast.SetComp), set), ((ast.Tuple,), tuple), ((ast.JoinedStr,), str)):
            if isinstance(node, kinds):
                return native
        if isinstance(node, ast.Constant):
            return type(node.value)
        if isinstance(node, ast.Call) and unshadowed_builtin(path, node.func) and node.func.id in ('list', 'dict', 'set', 'tuple', 'str', 'bytes', 'frozenset'):
            return getattr(builtins, node.func.id)
        return None

    @cache
    def standard_receiver(path, node, seen=frozenset()):
        """Follow single preceding bindings and documented return types without evaluating calls."""
        identity = (path, node)
        if identity in seen:
            return None
        seen = seen | {identity}
        native = native_type(path, node)
        if native is not None:
            return native, f'The receiver expression produces a Python {native.__name__}.'
        if isinstance(node, ast.Name):
            local = local_value(path, node)
            instance = None if local else instance_reference(stable_reference(path, node, allow_local=True))
            if not local and not instance:
                return None
            owner, initializer = (path, local[0]) if local else instance[1:]
            if owner == path and initializer.lineno >= node.lineno:
                return None
            supplied = standard_receiver(owner, initializer, seen)
            if supplied:
                native, evidence = supplied
                return native, f'{node.id} is initialized at {owner}:{initializer.lineno}. {evidence}'
        if isinstance(node, ast.Call):
            reference = stable_reference(path, node.func, allow_local=True)
            standard = STANDARD_FACTORIES.get(reference)
            if standard is not None and reference.split('.', 1)[0] not in captured_roots:
                return standard, f'{reference} supplies the standard {standard.__name__} interface.'
            if (reference in ('json.load', 'json.loads') and 'json' not in captured_roots and
                    len(node.args) == 1 and not node.keywords and not isinstance(node.args[0], ast.Starred)):
                return JSON_VALUE_TYPES, f'{reference} uses the standard JSON decoder without an override.'
            if isinstance(node.func, ast.Attribute):
                receiver = standard_receiver(path, node.func.value, seen)
                returned = receiver and STANDARD_RETURNS.get(receiver[0], {}).get(node.func.attr)
                if returned:
                    return returned, f'{receiver[0].__name__}.{node.func.attr} returns {returned.__name__}. {receiver[1]}'
        if isinstance(node, ast.Subscript):
            receiver = standard_receiver(path, node.value, seen)
            if receiver and (receiver[0] is JSON_VALUE_TYPES or
                             isinstance(node.slice, ast.Slice) and receiver[0] in (str, bytes, list, tuple)):
                return receiver
        if isinstance(node, ast.IfExp):
            yes, no = standard_receiver(path, node.body, seen), standard_receiver(path, node.orelse, seen)
            if yes and no and yes[0] is no[0] and isinstance(yes[0], type):
                return yes[0], f'Both branches produce Python {yes[0].__name__} values.'
        return None

    @cache
    def local_bindings(path, scope):
        """Retain values assigned once in the same function and reject competing bindings."""
        bindings_in_scope, candidates, other_names = Counter(), {}, set()
        for node in ast.walk(scope):
            if isinstance(node, ast.Nonlocal):
                other_names.update(node.names)
            if variable_scope(node) is not scope:
                continue
            name = lexical_bindings(node)
            if name:
                bindings_in_scope[name] += 1
            if isinstance(node, (ast.Global, ast.Nonlocal)):
                other_names.update(node.names)
            if isinstance(node, (ast.Import, ast.ImportFrom)):
                other_names.update(import_aliases(path, node))
            if isinstance(node, (ast.Assign, ast.AnnAssign)):
                if node.value is not None:
                    targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                    for target in targets:
                        if isinstance(target, ast.Name):
                            candidates[target.id] = (node.value, node.lineno)
            if isinstance(node, ast.NamedExpr) and isinstance(node.target, ast.Name):
                candidates[node.target.id] = (node.value, node.lineno)
        return {name: item for name, item in candidates.items() if bindings_in_scope[name] == 1 and name not in other_names}

    def local_value(path, node):
        """Recover a name's single initializer before this exact occurrence."""
        if not isinstance(node, ast.Name):
            return None
        scope = variable_scope(node)
        if not isinstance(scope, (ast.FunctionDef, ast.AsyncFunctionDef)):
            return None
        initializer = local_bindings(path, scope).get(node.id)
        return initializer if initializer and initializer[1] < node.lineno else None

    @cache
    def guarded_bindings(scope):
        """Index writes that could invalidate a type guard through reassignment or member replacement."""
        writes = defaultdict(list)
        escaping = set()
        for node in ast.walk(scope):
            if isinstance(node, (ast.Global, ast.Nonlocal)):
                escaping.update(node.names)
            if variable_scope(node) is not scope:
                continue
            name = lexical_bindings(node) if not isinstance(node, ast.arg) else None
            if isinstance(node, ast.Attribute) and isinstance(node.ctx, (ast.Store, ast.Del)):
                name, _ = reference_root(node)
            if isinstance(node, (ast.Import, ast.ImportFrom)):
                for alias in node.names:
                    writes[alias.asname or alias.name.split('.')[0]].append(node.lineno)
            if name:
                writes[name].append(node.lineno)
        return writes, escaping

    def guard_type(path, test, name, truth=True):
        """Read a positive builtin type check or invert the condition of an early exit."""
        if isinstance(test, ast.UnaryOp) and isinstance(test.op, ast.Not):
            return guard_type(path, test.operand, name, not truth)
        if isinstance(test, ast.BoolOp) and (truth and isinstance(test.op, ast.And) or not truth and isinstance(test.op, ast.Or)):
            return next((guard for child in test.values if (guard := guard_type(path, child, name, truth))), None)
        if not truth or not isinstance(test, ast.Call) or not unshadowed_builtin(path, test.func) or test.func.id != 'isinstance' or len(test.args) != 2 or test.keywords:
            return None
        receiver, checked = test.args
        if (isinstance(receiver, ast.Name) and receiver.id == name and unshadowed_builtin(path, checked)
                and checked.id in ('dict', 'list', 'set', 'tuple', 'str', 'bytes', 'frozenset')):
            return getattr(builtins, checked.id), test
        return None

    def guarded_receiver(path, node):
        """Recover the standard interface established by a dominating, unchanged type check."""
        if not isinstance(node, ast.Name):
            return None
        scope = variable_scope(node)
        if not isinstance(scope, (ast.FunctionDef, ast.AsyncFunctionDef)):
            return None
        writes, escaping = guarded_bindings(scope)
        if node.id in escaping:
            return None
        child = node
        while child is not scope:
            parent = parents.get(id(child))
            if parent is None:
                break
            guards = []
            if isinstance(parent, ast.If) and child is not parent.test:
                guards.append(guard_type(path, parent.test, node.id, child in parent.body))
            for _, body in ast.iter_fields(parent):
                if not isinstance(body, list) or child not in body:
                    continue
                for statement in reversed(body[:body.index(child)]):
                    if (isinstance(statement, ast.If) and not statement.orelse and
                            isinstance(statement.body[-1], (ast.Return, ast.Raise, ast.Break, ast.Continue))):
                        guards.append(guard_type(path, statement.test, node.id, False))
            for guard in guards:
                if guard and not any(line >= guard[1].lineno for line in writes.get(node.id, ())):
                    native, check = guard
                    return native, f'An isinstance guard at {path}:{check.lineno} checks the standard {native.__name__} interface for {node.id}.'
            child = parent
        return None

    @cache
    def input_parameters(scope):
        """Identify caller-supplied values whose name is never rebound in the captured function."""
        if not isinstance(scope, (ast.FunctionDef, ast.AsyncFunctionDef)):
            return frozenset()
        parameters = {arg.arg for arg in [*scope.args.posonlyargs, *scope.args.args, *scope.args.kwonlyargs]}
        for node in ast.walk(scope):
            if isinstance(node, ast.Nonlocal):
                parameters.difference_update(node.names)
            if variable_scope(node) is scope and not isinstance(node, ast.arg):
                if isinstance(node, (ast.Import, ast.ImportFrom)):
                    parameters.difference_update(item.asname or item.name.split('.')[0] for item in node.names)
                else:
                    parameters.discard(lexical_bindings(node))
        return frozenset(parameters)

    @cache
    def lexical_imports(path, scope):
        """Index one import per local name and reject captures, rebinding, or wildcard imports."""
        candidates, blocked = defaultdict(list), set()
        for item in ast.walk(scope):
            if isinstance(item, ast.Nonlocal):
                blocked.update(item.names)
            if variable_scope(item) is not scope:
                continue
            binding = lexical_bindings(item)
            if binding:
                blocked.add(binding)
            if isinstance(item, ast.Global):
                blocked.update(item.names)
            if isinstance(item, (ast.Import, ast.ImportFrom)):
                relative = isinstance(item, ast.ImportFrom) and item.level > 0
                if isinstance(item, ast.ImportFrom) and any(alias.name == '*' for alias in item.names):
                    return {}
                for name, source in import_aliases(path, item).items():
                    candidates[name].append((source, relative, item.lineno))
        return {name: items[0] for name, items in candidates.items() if len(items) == 1 and name not in blocked}

    def scoped_import(path, node, name):
        """Use a local import only after its declaration in the same lexical function."""
        scope = variable_scope(node)
        if not isinstance(scope, (ast.FunctionDef, ast.AsyncFunctionDef)):
            return None
        imported = lexical_imports(path, scope).get(name)
        return imported[:2] if imported and imported[2] < node.lineno else None

    def counts(node):
        """Count syntax metrics while excluding nested implementations from the current function."""
        branches = transforms = 0
        pending = list(ast.iter_child_nodes(node))
        while pending:
            child = pending.pop()
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)):
                continue
            if isinstance(child, (ast.If, ast.IfExp, ast.For, ast.AsyncFor, ast.While, ast.ExceptHandler, ast.Match, ast.comprehension, ast.BoolOp)):
                branches += 1
            if isinstance(child, ast.Call) and (isinstance(child.func, ast.Name) and child.func.id in ('map', 'filter', 'sorted') or (isinstance(child.func, ast.Attribute) and child.func.attr in ('sort', 'filter', 'map'))):
                transforms += 1
            pending.extend(ast.iter_child_nodes(child))
        return {'lines': getattr(node, 'end_lineno', node.lineno) - node.lineno + 1, 'branches': branches, 'dataTransforms': transforms}

    def definitions(path, node, prefix=''):
        """Index lexical definitions without assigning library-specific entry points or storage roles."""
        for child in ast.iter_child_nodes(node):
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                label = f'{prefix}{child.name}'
                item = add_node(path, child, 'function', label, metrics=counts(child))
                functions[id(child)] = item
                names[f'{modules[path]}.{label}'] = item
                declarations[f'{modules[path]}.{label}'] = (path, child)
                definitions(path, child, f'{label}.')
            elif isinstance(child, ast.ClassDef):
                definitions(path, child, f'{prefix}{child.name}.')
            else:
                definitions(path, child, prefix)
    def import_aliases(path, node):
        """Normalize explicit imports and leave wildcard imports unresolved."""
        if isinstance(node, ast.Import):
            return {alias.asname or alias.name.split('.')[0]: alias.name if alias.asname else alias.name.split('.')[0] for alias in node.names}
        if isinstance(node, ast.ImportFrom):
            base = node.module or ''
            if node.level:
                package = modules[path] if path.endswith('/__init__.py') else modules[path].rpartition('.')[0]
                parts = package.split('.') if package else []
                base = '.'.join(parts[:len(parts) - node.level + 1] + ([base] if base else []))
            return {alias.asname or alias.name: f'{base}.{alias.name}'.strip('.') for alias in node.names if alias.name != '*'}
        return {}

    for path, source in files.items():
        try:
            trees[path] = ast.parse(source['text'], filename=path)
        except SyntaxError as error:
            result['diagnostics'].append({'code': 'PYTHON_SYNTAX', 'message': error.msg, 'file': path, 'line': error.lineno or 1})
            continue
        modules[path], imports[path], assignments[path] = (module_name(path), {}, {})
        top_imports[path], all_imports[path], relative_imports[path], bound[path], mutated[path] = ({}, defaultdict(set), set(), Counter(), set())
        for node in ast.walk(trees[path]):
            local_name = lexical_bindings(node)
            if local_name:
                bound[path][local_name] += 1
            if isinstance(node, ast.Attribute) and isinstance(node.ctx, (ast.Store, ast.Del)):
                root, _ = reference_root(node)
                mutated[path].add(root)
            if isinstance(node, (ast.Import, ast.ImportFrom)):
                aliases = import_aliases(path, node)
                imports[path].update(aliases)
                for alias, imported in aliases.items():
                    all_imports[path][alias].add(imported)
                if isinstance(node, ast.ImportFrom) and any(alias.name == '*' for alias in node.names):
                    wildcard_files.add(path)
            elif isinstance(node, ast.Assign):
                for target in node.targets:
                    if isinstance(target, ast.Name):
                        assignments[path][target.id] = node.value
        for statement in trees[path].body:
            aliases = import_aliases(path, statement)
            top_imports[path].update(aliases)
            if isinstance(statement, ast.ImportFrom) and statement.level:
                relative_imports[path].update(aliases)
            for alias, target in aliases.items():
                exports[f'{modules[path]}.{alias}'] = target
            if isinstance(statement, ast.ClassDef):
                classes[f'{modules[path]}.{statement.name}'] = (path, statement)
            elif isinstance(statement, (ast.Assign, ast.AnnAssign)):
                targets = statement.targets if isinstance(statement, ast.Assign) else [statement.target]
                if statement.value is not None:
                    for target in targets:
                        if isinstance(target, ast.Name):
                            identity = f'{modules[path]}.{target.id}'
                            bindings[identity] = (path, statement.value)
                            if isinstance(statement, ast.AnnAssign):
                                annotations[identity] = statement.annotation
    for path in trees:
        definitions(path, trees[path])
    captured_roots = {module.split('.', 1)[0] for module in modules.values()}
    shared = SimpleNamespace(context=context, result=result, nodes=nodes, functions=functions, names=names, imports=imports, assignments=assignments, modules=modules, trees=trees, files=files, projects=projects, bindings=bindings, classes=classes, declarations=declarations, parents=parents, span=span, add_node=add_node, edge=edge, qualified=qualified, value=value, symbol=symbol, stable_reference=stable_reference, annotation_reference=annotation_reference, variable_scope=variable_scope, input_parameters=input_parameters)
    for tree in trees.values():
        for parent in ast.walk(tree):
            for child in ast.iter_child_nodes(parent):
                parents[id(child)] = parent
    rules = []
    for index, file in enumerate(context.get('ruleFiles', [])):
        spec = importlib.util.spec_from_file_location(f'flower_rule_{index}', file)
        if spec is None or spec.loader is None:
            raise ValueError('Could not load the configured analyzer rule module')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        rules.append(module.create_rule(shared))
    for rule in rules:
        if hasattr(rule, 'prepare'):
            rule.prepare()

    class Calls(ast.NodeVisitor):
        """Track lexical owners while optional rule modules interpret library-specific syntax."""

        def __init__(self, path):
            """Keep ownership and parameter shadowing local to a captured source file."""
            self.path, self.owner, self.parameters = (path, None, set())
            self.standard_calls = 0
            for rule in rules:
                if hasattr(rule, 'begin_file'):
                    rule.begin_file(path)

        def source(self, node):
            """Return the lexical implementation or its module-initialization entry point."""
            return self.owner or add_node(self.path, trees[self.path], 'entrypoint', f'{self.path} (module)', id=f'module:{self.path}', properties={'entrypoint': 'module-initialization', 'display': 'detail'})

        def visit_FunctionDef(self, node):
            """Traverse a body under its own symbol and restore the surrounding lexical scope."""
            previous, parameters = (self.owner, self.parameters)
            self.owner = functions[id(node)]
            self.parameters = {item.arg for item in [*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs]}
            for rule in rules:
                if hasattr(rule, 'enter_function'):
                    rule.enter_function(self.path, node)
            for statement in node.body:
                self.visit(statement)

            for rule in reversed(rules):
                if hasattr(rule, 'leave_function'):
                    rule.leave_function(self.path, node)
            self.owner, self.parameters = (previous, parameters)
        visit_AsyncFunctionDef = visit_FunctionDef

        def visit_Assign(self, node):
            """Notify rules of assignments before traversing their expressions."""
            for rule in rules:
                if hasattr(rule, 'assign'):
                    rule.assign(self.path, node)
            self.generic_visit(node)

        def visit_AnnAssign(self, node):
            """Provide assignment evidence for annotated values as well as plain assignments."""
            if node.value is not None:
                assignment = ast.copy_location(ast.Assign(targets=[node.target], value=node.value), node)
                for rule in rules:
                    if hasattr(rule, 'assign'):
                        rule.assign(self.path, assignment)
            self.generic_visit(node)

        def visit_With(self, node):
            """Make context-manager values available only after their expressions have been visited."""
            for item in node.items:
                self.visit(item.context_expr)
                for rule in rules:
                    if hasattr(rule, 'bind_context'):
                        rule.bind_context(self.path, item, isinstance(node, ast.AsyncWith))
            for statement in node.body:
                self.visit(statement)
            for item in reversed(node.items):
                for rule in reversed(rules):
                    if hasattr(rule, 'unbind_context'):
                        rule.unbind_context(self.path, item)

        visit_AsyncWith = visit_With

        def visit_Call(self, node):
            """Resolve known symbols and preserve unresolved calls not claimed by a rule."""
            path = self.path
            target = None if isinstance(node.func, ast.Name) and node.func.id in self.parameters else symbol(path, node.func, self.owner)
            handled = False
            if target:
                edge(self.source(node), target, path, node)
                handled = True
            for rule in rules:
                if hasattr(rule, 'call') and rule.call(path, node, lambda: self.source(node)):
                    handled = True
            if self.owner:
                for argument in node.args:
                    callback = symbol(path, argument, self.owner)
                    if callback:
                        edge(self.owner, callback, path, argument, evidence='python-callback-reference', confidence='inferred')
                if not handled and not self.known_call(node):
                    result['unresolved'].append({'from': self.owner['id'], 'fallback': True, 'expression': ast.unparse(node.func)[:180], 'reason': 'external-library-or-dynamic-call', **span(path, node)})
            self.generic_visit(node)

        def known_call(self, node):
            """Record source constructors and library boundaries before retaining a dynamic gap."""
            path = self.path
            constructor = source_class(path, node.func)
            if constructor:
                identity, definition_path, declaration = constructor
                target = class_member(identity, '__init__')
                if not target:
                    target = add_node(definition_path, declaration, 'function', declaration.name, properties={'constructor': True})
                edge(self.owner, target, path, node, 'call', 'python-class-construction', 'inferred')
                return True
            imported = stable_reference(path, node.func)
            standard = standard_call(path, node.func, imported)
            if not standard and isinstance(node.func, ast.Attribute):
                member = node.func.attr
                receiver = standard_receiver(path, node.func.value)
                if receiver and any(callable(getattr(native, member, None))
                                    for native in (JSON_VALUE_TYPES if receiver[0] is JSON_VALUE_TYPES else (receiver[0],))):
                    standard = receiver[1]
                elif not receiver:
                    guarded = guarded_receiver(path, node.func.value)
                    if guarded and callable(getattr(guarded[0], member, None)):
                        target, _ = self.member_target(node.func)
                        if not target:
                            standard = guarded[1]
            if standard:
                root, suffix = reference_root(node.func)
                target = '.'.join([root, *suffix]) if root else node.func.attr
                result['callBoundaries'].append({'from': self.owner['id'], 'kind': 'standard-api', 'target': target[:180], 'evidence': standard, **span(path, node)})
                self.standard_calls += 1
                return True
            if (unshadowed_builtin(path, node.func) and node.func.id in ('eval', 'exec') and node.args
                    and isinstance(node.args[0], ast.Name) and node.args[0].id in input_parameters(variable_scope(node))):
                result['callBoundaries'].append({'from': self.owner['id'], 'kind': 'runtime-destination', 'target': node.func.id,
                                                 'evidence': f'Python evaluates source passed in parameter {node.args[0].id}.', **span(path, node)})
                return True
            alias = local_value(path, node.func)
            if alias:
                target = names.get(stable_reference(path, alias[0], allow_local=True))
                if target:
                    edge(self.owner, target, path, node, 'call', 'python-source-alias', 'inferred')
                    return True
            package_identity = external_package(path, imported)
            if not package_identity and isinstance(node.func, ast.Attribute):
                target, package_identity = self.member_target(node.func)
                if target:
                    edge(self.owner, target, path, node, 'call', 'python-source-member', 'inferred')
                    return True
            if not package_identity:
                return False
            package, exported_name, distribution = package_identity
            project_id = files[path]['projectId']
            target = add_node(path, node, 'external', f'{package}::{exported_name}',
                              id=f'library:{project_id}:python:{package}.{exported_name}', runtime='library', layer='library',
                              properties={'sourceRole': 'reference', 'libraryModule': package, 'libraryExport': exported_name,
                                          'declarationPackage': distribution, 'implementationCaptured': False})
            edge(self.owner, target, path, node, 'call', 'python-declared-library', 'inferred')
            return True

        def member_target(self, expression):
            """Resolve a captured receiver or an instance initialized by its declared library."""
            path, receiver, member = self.path, expression.value, expression.attr
            instance_receiver = isinstance(receiver, ast.Name) and receiver.id in ('self', 'cls')
            super_receiver = (isinstance(receiver, ast.Call) and isinstance(receiver.func, ast.Name)
                              and receiver.func.id == 'super' and not receiver.args and not receiver.keywords
                              and standard_call(path, receiver.func, None))
            if instance_receiver or super_receiver:
                label, dot, _ = self.owner['label'].rpartition('.')
                owner = declarations.get(f"{modules[path]}.{self.owner['label']}")
                if dot and owner:
                    _, method = owner
                    arguments = [*method.args.posonlyargs, *method.args.args]
                    static = any(isinstance(item, ast.Name) and item.id == 'staticmethod' for item in method.decorator_list)
                    if not static and arguments and (super_receiver or arguments[0].arg == receiver.id):
                        return class_member(f'{modules[path]}.{label}', member, super_receiver), None
            local = local_value(path, receiver)
            if local and isinstance(local[0], ast.Call):
                declaration = source_class(path, local[0].func)
                if declaration:
                    return class_member(declaration[0], member), None
            identity = stable_reference(path, receiver, allow_local=True)
            external = library_instance(identity)
            if external:
                origin, annotation, replaced_members = external
                if member not in replaced_members:
                    return None, external_package(origin, f'{annotation}.{member}')
            instance = instance_reference(identity)
            if not instance:
                return None, None
            _, origin, initializer = instance
            if not isinstance(initializer, ast.Call):
                return None, None
            source = source_class(origin, initializer.func)
            if source:
                return class_member(source[0], member), None
            return None, None

    for path, tree in trees.items():
        calls = Calls(path)
        calls.visit(tree)
        if calls.standard_calls:
            result['diagnostics'].append({'code': 'STANDARD_LIBRARY_CALLS', 'file': path,
                                          'message': f'{calls.standard_calls} calls use Python builtins or standard-library imports.'})
        result['analyzedFiles'].append(path)
    calls = {(path, node.lineno, span(path, node)['column']): node for path, tree in trees.items() for node in ast.walk(tree) if isinstance(node, ast.Call)}
    for request in result['requests']:
        node = calls.get((request['file'], request['line'], request.get('column')))
        if node is not None:
            request['invocation'] = invocation(request['file'], node)
    previous_nodes = {item['id'] for item in context.get('previous', {}).get('nodes', [])}
    result['nodeContexts'] = [{'nodeId': item['id'], 'contexts': item['executionContexts']} for item in result['nodes'] if item['id'] in previous_nodes and item.get('executionContexts')]
    previous_edges = {item['id'] for item in context.get('previous', {}).get('edges', [])}
    result['nodes'] = [item for item in result['nodes'] if item['id'] not in previous_nodes]
    result['edges'] = list({item['id']: item for item in result['edges'] if item['id'] not in previous_edges}.values())
    return result

def main():
    """Read the isolated analyzer protocol and emit exactly one UTF-8 JSON response."""
    context = json.loads(sys.stdin.buffer.read().decode('utf-8'))
    if context.get('protocolVersion') != 1:
        raise ValueError('Expected protocolVersion 1')
    sys.stdout.buffer.write(json.dumps({'protocolVersion': 1, 'analysis': analyze(context)}, ensure_ascii=False).encode('utf-8'))
if __name__ == '__main__':
    main()
