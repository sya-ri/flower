"""Infer SQLModel resource dependencies from known model and Session declarations."""
import ast
from types import SimpleNamespace


def create_rule(c):
    """Keep model instances and Session aliases scoped to one analyzer invocation."""
    tables, models, stack, sessions, session_stack = {}, {}, [], set(), []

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

    def session_type(path, node, seen=None):
        """Resolve Session annotations through imports and Annotated aliases."""
        if node is None:
            return False
        seen = set() if seen is None else seen
        name = c.qualified(path, node)
        if name in ("sqlmodel.Session", "sqlmodel.ext.asyncio.session.AsyncSession"):
            return True
        if name in c.bindings and name not in seen:
            target_path, target = c.bindings[name]
            return session_type(target_path, target, seen | {name})
        if isinstance(node, ast.Subscript):
            if c.qualified(path, node.value) in ("typing.Annotated", "typing_extensions.Annotated"):
                return isinstance(node.slice, ast.Tuple) and bool(node.slice.elts) and session_type(path, node.slice.elts[0], seen)
            return session_type(path, node.value, seen)
        return False

    def session(path, node):
        """Recognize a typed Session variable or a direct Session constructor."""
        return isinstance(node, ast.Name) and node.id in sessions or isinstance(node, ast.Call) and session_type(path, node.func)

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
        stack.clear()
        session_stack.clear()

    def enter_function(path, node):
        """Preserve captured aliases and apply the function's parameter annotations."""
        stack.append(dict(models))
        session_stack.append(set(sessions))
        for argument in [*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs]:
            models.pop(argument.arg, None)
            sessions.discard(argument.arg)
            if session_type(path, argument.annotation):
                sessions.add(argument.arg)
            resource = annotated_model(path, argument.annotation)
            if resource:
                models[argument.arg] = resource

    def leave_function(path, node):
        """Restore the aliases owned by the surrounding lexical scope."""
        models.clear()
        models.update(stack.pop())
        sessions.clear()
        sessions.update(session_stack.pop())

    def assign(path, node):
        """Track known model instances and Session constructors after an assignment."""
        resource = model(path, node.value)
        is_session = session(path, node.value)
        for target in node.targets:
            if isinstance(target, ast.Name):
                models.pop(target.id, None)
                sessions.discard(target.id)
                if resource:
                    models[target.id] = resource
                if is_session:
                    sessions.add(target.id)

    def call(path, node, owner):
        """Emit query and Session resource evidence while avoiding unrelated get/add methods."""
        name = node.func.attr if isinstance(node.func, ast.Attribute) else ""
        if c.qualified(path, node.func) == "sqlmodel.select" and node.args:
            resource = tables.get(c.qualified(path, node.args[0]))
            if resource:
                c.edge(owner(), resource, path, node, "read", "sqlmodel-model-reference", "inferred")
                return True
        if name in ("get", "add", "delete", "refresh", "select_from") and node.args:
            if not (selection(path, node.func.value) if name == "select_from" else session(path, node.func.value)):
                return False
            resource = model(path, node.args[0])
            if resource:
                c.edge(owner(), resource, path, node, "write" if name in ("add", "delete") else "read", "sqlmodel-model-reference", "inferred")
                return True
        return False

    return SimpleNamespace(prepare=prepare, begin_file=begin_file, enter_function=enter_function, leave_function=leave_function, assign=assign, call=call)
