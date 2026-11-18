"""Infer SQLModel resource dependencies from known model and Session declarations."""
import ast
from collections import Counter, defaultdict
from types import SimpleNamespace


# Generative Select methods retain their library identity without executing a statement.
SELECT_BUILDERS = frozenset((
    'where', 'filter', 'filter_by', 'limit', 'offset', 'order_by', 'group_by', 'having',
    'distinct', 'options', 'select_from', 'join', 'outerjoin', 'subquery', 'scalar_subquery',
))

def create_rule(c):
    """Keep model instances and Session aliases scoped to one analyzer invocation."""
    tables, models, queries, sessions, stack = {}, {}, {}, {}, []
    writes = Counter()
    context_names, linear_names = set(), set()
    captured_roots = {name.split('.', 1)[0] for name in c.modules.values()}

    def sqlmodel_class(path, node, seen=None):
        """Follow local base classes to a SQLModel import without importing the target."""
        seen = set() if seen is None else seen
        for base in node.bases:
            name = c.qualified(path, base)
            if name == "sqlmodel.SQLModel":
                return True
            if name in c.classes and name not in seen:
                target_path, target = c.classes[name]
                if sqlmodel_class(target_path, target, seen | {name}):
                    return True
        return False

    def session_kind(path, node, annotation=False, seen=frozenset()):
        """Resolve Session annotations through imports and Annotated aliases."""
        if node is None:
            return None
        name = c.annotation_reference(path, node) if annotation else c.stable_reference(path, node, allow_local=True)
        if name in ('sqlmodel.Session', 'sqlmodel.orm.session.Session', 'sqlmodel.ext.asyncio.session.AsyncSession'):
            return 'sqlmodel'
        if name in ('sqlalchemy.orm.Session', 'sqlalchemy.orm.session.Session', 'sqlalchemy.ext.asyncio.AsyncSession', 'sqlalchemy.ext.asyncio.session.AsyncSession'):
            return 'sqlalchemy'
        if name in c.bindings and name not in seen:
            target_path, target = c.bindings[name]
            return session_kind(target_path, target, annotation, seen | {name})
        if annotation and isinstance(node, ast.Subscript) and isinstance(node.slice, ast.Tuple) and node.slice.elts:
            if c.annotation_reference(path, node.value) in ('typing.Annotated', 'typing_extensions.Annotated'):
                return session_kind(path, node.slice.elts[0], True, seen)
        return None

    def session(path, node):
        """Recognize a typed Session variable or a direct Session constructor."""
        if isinstance(node, ast.Name):
            return sessions.get(node.id)
        if isinstance(node, ast.Call):
            return session_kind(path, node.func)
        return None

    def annotated_model(path, node, seen=None):
        """Resolve a table annotation without assuming a multi-model union picks one table."""
        if node is None:
            return None
        seen = set() if seen is None else seen
        identity = c.qualified(path, node)
        if identity in tables:
            return tables[identity]
        if identity in c.bindings and identity not in seen:
            target_path, target = c.bindings[identity]
            return annotated_model(target_path, target, seen | {identity})
        if isinstance(node, ast.Subscript) and c.qualified(path, node.value) in ("typing.Annotated", "typing_extensions.Annotated"):
            if isinstance(node.slice, ast.Tuple) and node.slice.elts:
                return annotated_model(path, node.slice.elts[0], seen)
        return None

    def selection(path, node):
        """Identify query chains originating from the SQLModel select constructor."""
        if isinstance(node, ast.Call):
            if c.qualified(path, node.func) == "sqlmodel.select":
                return True
            if isinstance(node.func, ast.Attribute):
                return selection(path, node.func.value)
        return False

    def statement(path, node):
        """Follow a captured statement and preserve the distinction between reading and writing."""
        if isinstance(node, ast.Name):
            return queries.get(node.id)
        if not isinstance(node, ast.Call):
            return None
        name = c.stable_reference(path, node.func)
        if name in (
            'sqlmodel.select', 'sqlmodel.insert', 'sqlmodel.update', 'sqlmodel.delete',
            'sqlalchemy.select', 'sqlalchemy.insert', 'sqlalchemy.update', 'sqlalchemy.delete',
            'sqlalchemy.sql.select', 'sqlalchemy.sql.insert', 'sqlalchemy.sql.update', 'sqlalchemy.sql.delete',
        ):
            operation = 'read' if name.endswith('.select') else 'write'
            arguments = node.args if operation == 'read' else node.args[:1]
            return operation, statement_tables(path, arguments), name == 'sqlmodel.select'
        if not isinstance(node.func, ast.Attribute) or node.func.attr not in (
            'where', 'filter', 'filter_by', 'limit', 'offset', 'order_by', 'group_by', 'having',
            'distinct', 'options', 'select_from', 'join', 'outerjoin', 'values', 'returning',
        ):
            return None
        previous = statement(path, node.func.value)
        if not previous:
            return None
        operation, resources, sqlmodel_select = previous
        if node.func.attr in ('select_from', 'join', 'outerjoin') and operation == 'read':
            resources = {**resources, **statement_tables(path, node.args[:1])}
        return operation, resources, sqlmodel_select

    def statement_tables(path, arguments):
        """Collect captured tables from model and model-column arguments."""
        resources = {}
        for argument in arguments:
            resource = tables.get(c.qualified(path, argument))
            if not resource and isinstance(argument, ast.Attribute):
                resource = tables.get(c.qualified(path, argument.value))
            if resource:
                resources[resource['id']] = resource
            elif isinstance(argument, ast.Call):
                identity = c.stable_reference(path, argument.func) or ''
                if identity == 'sqlmodel.col' or identity.startswith(('sqlmodel.func.', 'sqlalchemy.func.', 'sqlalchemy.sql.func.')):
                    resources.update(statement_tables(path, argument.args))
                elif isinstance(argument.func, ast.Attribute) and argument.func.attr in ('subquery', 'scalar_subquery'):
                    nested = statement(path, argument.func.value)
                    if nested and nested[0] == 'read':
                        resources.update(nested[1])
        return resources

    def forwards_receiver(path, declaration, yielded):
        """Recognize a session passed on from a receiver whose concrete provider is selected elsewhere."""
        if not isinstance(yielded.value, ast.Name):
            return False
        parent = c.parents.get(id(yielded))
        while parent is not None and parent is not declaration:
            if isinstance(parent, (ast.With, ast.AsyncWith)):
                for item in parent.items:
                    alias, initializer = item.optional_vars, item.context_expr
                    if isinstance(alias, ast.Name) and alias.id == yielded.value.id:
                        if any(isinstance(node, ast.Name) and node.id == alias.id and node is not alias
                               and isinstance(node.ctx, (ast.Store, ast.Del)) for node in ast.walk(parent)):
                            return False
                        return (isinstance(initializer, ast.Call) and isinstance(initializer.func, ast.Attribute)
                                and c.stable_reference(path, initializer.func, allow_local=True) is None)
            parent = c.parents.get(id(parent))
        return False

    def managed_session(path, context, is_async):
        """Read the type yielded by a recognized context manager using annotation-only imports."""
        kind = session_kind(path, context.func)
        if kind:
            return kind
        factory = c.declarations.get(c.stable_reference(path, context.func, allow_local=True))
        if not factory:
            return None
        origin, declaration = factory
        decorator = 'contextlib.asynccontextmanager' if is_async else 'contextlib.contextmanager'
        annotation = declaration.returns
        if not isinstance(annotation, ast.Subscript) or not any(c.stable_reference(origin, item) == decorator for item in declaration.decorator_list):
            return None
        generator = c.annotation_reference(origin, annotation.value)
        kinds = ('AsyncGenerator', 'AsyncIterator') if is_async else ('Generator', 'Iterator')
        if generator not in {f'{module}.{kind}' for module in ('typing', 'collections.abc') for kind in kinds}:
            return None
        yielded = annotation.slice.elts[0] if isinstance(annotation.slice, ast.Tuple) and annotation.slice.elts else annotation.slice
        kind = session_kind(origin, yielded, annotation=True)
        if kind == 'sqlalchemy':
            yields = [node for node in ast.walk(declaration) if isinstance(node, (ast.Yield, ast.YieldFrom)) and c.variable_scope(node) is declaration]
            if yields and all(isinstance(node, ast.Yield) and forwards_receiver(origin, declaration, node) for node in yields):
                return 'delegated-sqlalchemy'
        return kind

    def bind_context(path, item, is_async):
        """Bind the session only for a context manager with captured type evidence."""
        target, context = item.optional_vars, item.context_expr
        if not isinstance(target, ast.Name):
            return
        sessions.pop(target.id, None)
        queries.pop(target.id, None)
        models.pop(target.id, None)
        if isinstance(context, ast.Call) and target.id in context_names:
            kind = managed_session(path, context, is_async)
            if kind:
                sessions[target.id] = kind

    def unbind_context(path, item):
        """Discard session ownership when leaving its managed context."""
        if isinstance(item.optional_vars, ast.Name):
            sessions.pop(item.optional_vars.id, None)

    def model(path, node):
        """Identify a declared table or an instance produced by known model and Session operations."""
        if isinstance(node, ast.Await):
            return model(path, node.value)
        if isinstance(node, ast.Name) and node.id in models:
            return models[node.id]
        direct = tables.get(c.qualified(path, node))
        if direct:
            return direct
        if isinstance(node, ast.Call):
            direct = tables.get(c.qualified(path, node.func))
            if direct:
                return direct
            if isinstance(node.func, ast.Attribute):
                if node.func.attr in ("model_validate", "parse_obj"):
                    return tables.get(c.qualified(path, node.func.value))
                if node.func.attr == "get" and node.args and session(path, node.func.value):
                    return tables.get(c.qualified(path, node.args[0]))
        return None

    def prepare():
        """Register actual table classes, honoring explicit table names when supplied."""
        for identity, (path, declaration) in c.classes.items():
            if not any(item.arg == "table" and isinstance(item.value, ast.Constant) and item.value.value is True for item in declaration.keywords) or not sqlmodel_class(path, declaration):
                continue
            name = declaration.name.lower()
            for field in declaration.body:
                if isinstance(field, ast.Assign) and any(isinstance(target, ast.Name) and target.id == "__tablename__" for target in field.targets):
                    name = c.value(path, field.value) or name
            tables[identity] = c.add_node(path, declaration, "store", name, runtime="database", layer="data", properties={"storage": "table", "extractor": "sqlmodel-table"})

    def begin_file(path):
        """Prevent aliases from leaking across source files."""
        models.clear()
        sessions.clear()
        queries.clear()
        stack.clear()
        writes.clear()
        context_names.clear()
        linear_names.clear()

    def binding_suites(node):
        """Count writes and identify repeated declarations within a single statement suite."""
        sites, context_writes = defaultdict(list), Counter()
        for target in ast.walk(node):
            if not isinstance(target, ast.Name) or not isinstance(target.ctx, (ast.Store, ast.Del)):
                continue
            name = target.id
            writes[name] += 1
            parent = c.parents.get(id(target))
            if c.variable_scope(target) is not node:
                continue
            if isinstance(parent, ast.withitem) and parent.optional_vars is target:
                context_writes[name] += 1
            if isinstance(parent, (ast.Assign, ast.AnnAssign)):
                block = c.parents.get(id(parent))
                for field, statements in ast.iter_fields(block) if block is not None else ():
                    if isinstance(statements, list) and parent in statements:
                        sites[name].append((id(block), field))
                        break
        context_names.update(name for name, count in context_writes.items() if count == writes[name])
        linear_names.update(name for name, items in sites.items() if len(items) == writes[name] and len(set(items)) == 1)

    def enter_function(path, node):
        """Preserve captured aliases and apply the function's parameter annotations."""
        stack.append((dict(models), dict(queries), dict(sessions), writes.copy(), set(context_names), set(linear_names)))
        writes.clear()
        context_names.clear()
        linear_names.clear()
        binding_suites(node)
        for name in writes:
            queries.pop(name, None)
            sessions.pop(name, None)
        arguments = [*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs]
        arguments += [item for item in (node.args.vararg, node.args.kwarg) if item is not None]
        for argument in arguments:
            models.pop(argument.arg, None)
            queries.pop(argument.arg, None)
            sessions.pop(argument.arg, None)
            kind = session_kind(path, argument.annotation, annotation=True)
            if not writes[argument.arg] and kind:
                sessions[argument.arg] = kind
            resource = annotated_model(path, argument.annotation)
            if resource:
                models[argument.arg] = resource

    def leave_function(path, node):
        """Restore the aliases owned by the surrounding lexical scope."""
        outer_models, outer_queries, outer_sessions, outer_writes, outer_context, outer_linear = stack.pop()
        for current, outer in ((models, outer_models), (queries, outer_queries), (sessions, outer_sessions), (writes, outer_writes), (context_names, outer_context), (linear_names, outer_linear)):
            current.clear()
            current.update(outer)

    def assign(path, node):
        """Track known model instances and Session constructors after an assignment."""
        resource = model(path, node.value)
        kind = session(path, node.value)
        query = statement(path, node.value)
        for target in node.targets:
            if isinstance(target, ast.Name):
                models.pop(target.id, None)
                sessions.pop(target.id, None)
                queries.pop(target.id, None)
                if resource:
                    models[target.id] = resource
                if writes[target.id] <= 1 and kind:
                    sessions[target.id] = kind
                if query and (writes[target.id] <= 1 or target.id in linear_names):
                    queries[target.id] = query

    def call(path, node, owner):
        """Emit query and Session resource evidence while avoiding unrelated get/add methods."""
        name = node.func.attr if isinstance(node.func, ast.Attribute) else ""
        kind = session(path, node.func.value) if name in ('exec', 'execute', 'scalars') else None
        if kind and (name != 'exec' or kind != 'sqlalchemy'):
            argument = node.args[0] if node.args else next((item.value for item in node.keywords if item.arg == 'statement'), None)
            query = statement(path, argument)
            delegated = kind == 'delegated-sqlalchemy' and name == 'exec'
            if query and query[1] and (not delegated or query[2]):
                operation, resources, _ = query
                evidence = 'sqlmodel-delegated-statement-target' if delegated else 'sqlmodel-statement-execution'
                for resource in resources.values():
                    c.edge(owner(), resource, path, node, operation, evidence, 'inferred')
                return True
        if c.qualified(path, node.func) == "sqlmodel.select" and node.args:
            resource = tables.get(c.qualified(path, node.args[0]))
            if resource:
                c.edge(owner(), resource, path, node, "read", "sqlmodel-model-reference", "inferred")
                return True
        if name in ("get", "add", "delete", "refresh", "select_from") and node.args:
            receiver = selection(path, node.func.value) if name == "select_from" else session(path, node.func.value)
            if receiver:
                resource = model(path, node.args[0])
                if resource:
                    c.edge(owner(), resource, path, node, "write" if name in ("add", "delete") else "read", "sqlmodel-model-reference", "inferred")
                    return True
        if name in SELECT_BUILDERS and not ({'sqlmodel', 'sqlalchemy'} & captured_roots):
            query = statement(path, node.func.value)
            if query and query[0] == 'read':
                project = c.files[path]['projectId']
                member = f'Select.{name}'
                boundary = c.add_node(path, node, 'external', f'sqlalchemy::{member}',
                                      id=f'library:{project}:python:sqlalchemy.{member}', runtime='library', layer='library',
                                      properties={'sourceRole': 'reference', 'libraryModule': 'sqlalchemy',
                                                  'libraryExport': member, 'implementationCaptured': False})
                producer = 'sqlmodel' if query[2] else 'sqlalchemy'
                c.edge(owner(), boundary, path, node, 'library', f'{producer}.select constructs a SQLAlchemy Select statement', 'inferred')
                return True
        return False

    return SimpleNamespace(prepare=prepare, begin_file=begin_file, enter_function=enter_function, leave_function=leave_function, assign=assign, bind_context=bind_context, unbind_context=unbind_context, call=call)
