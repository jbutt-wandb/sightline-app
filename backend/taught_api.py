"""API routes for taught snag types and categories."""

from fastapi import APIRouter
from pydantic import BaseModel

import taught_store
from models import CategoryInfo

router = APIRouter(prefix="/api")


class CategoryList(BaseModel):
    categories: list[CategoryInfo]


@router.get("/categories")
def list_categories() -> CategoryList:
    return CategoryList(categories=taught_store.all_categories())
